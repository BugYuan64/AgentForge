import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveVideoProviderReadiness } from "../../domains/video/src/mcp/handlers/envAndCatalogHandlers.js";
import { createMediaHandlers } from "../../domains/video/src/mcp/server.js";
import { parseLrcToCaptions } from "../../domains/video/src/shared/audio.js";
import {
  PluginRegistryConfigSchema,
  StoryboardSchema,
  type VideoProviderPlugin,
  VideoProviderPluginSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import { sha256String } from "../../domains/video/src/shared/hash.js";
import {
  isTransientSegmentBrowserError,
  renderSegmentWithRetry,
} from "../../domains/video/src/video-code/renderer.js";
import { buildDiffusionProviderRoster } from "../../domains/video/src/video-diffusion/diffusionDefaults.js";
import {
  createHttpApiVideoProviderModule,
  formatFetchErrorWithCause,
} from "../../domains/video/src/video-diffusion/httpVideoProvider.js";
import {
  DiffusionJobLedger,
  DiffusionJobRecordSchema,
} from "../../domains/video/src/video-diffusion/jobLedger.js";
import { UnifiedResourceRegistryFileSchema } from "../../platform/resources/contracts.js";
import { pluginRegistryToUnifiedResources } from "../../platform/resources/migration.js";
import { resolveRoleTaskSkills } from "../../platform/skills/resolver.js";
import {
  alignImageToTargetResolution,
  extractCodexImageErrorDetail,
} from "../../resources/src/imageProviders/codexImage.js";

const REPO_ROOT = path.resolve(".");
const tempDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeMockVideoProviderRegistry(root: string, provider: VideoProviderPlugin): string {
  const registry = UnifiedResourceRegistryFileSchema.parse(
    JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "resources/registry/agentforge.resources.json"), "utf8"),
    ),
  );
  const mockResources = pluginRegistryToUnifiedResources(
    PluginRegistryConfigSchema.parse({ videoProviders: [provider] }),
  ).resources;
  registry.resources = [
    ...registry.resources.filter((resource) => !resource.tags.includes("category:video_provider")),
    ...mockResources,
  ];
  if (registry.roles?.visualReviewer) registry.roles.visualReviewer.enabled = false;

  const configPath = path.join(root, "agentforge.resources.json");
  fs.writeFileSync(configPath, JSON.stringify(registry, null, 2), "utf8");
  return configPath;
}

afterEach(async () => {
  while (closers.length > 0) {
    try {
      await closers.pop()!();
    } catch {
      // Ignore already closed handles.
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
  }
});

function makeSyntheticMp4(outPath: string, color = "0x1e293b", durationSec = 0.5): void {
  execFileSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=${color}:s=320x180:d=${durationSec}:r=24`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      outPath,
    ],
    { windowsHide: true, stdio: "ignore" },
  );
}

function makeSolidPng(outPath: string, width: number, height: number): void {
  execFileSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=0x223344:s=${width}x${height}:d=0.1`,
      "-frames:v",
      "1",
      outPath,
    ],
    { windowsHide: true, stdio: "ignore" },
  );
}

function probeImageDimensions(filePath: string): string {
  return execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height",
      "-of",
      "csv=p=0",
      filePath,
    ],
    { encoding: "utf8", windowsHide: true },
  ).trim();
}

describe("Wave 3 — Long-Form Render Resilience, Diffusion Industrialization, Credits, and Pixel Cinema", () => {
  it("retries transient Chromium segment crashes, fails fast on non-transient errors, and auto-switches >1800-frame final renders to async", async () => {
    expect(isTransientSegmentBrowserError(new Error("Protocol error: Target closed."))).toBe(true);
    expect(isTransientSegmentBrowserError(new Error("Session closed unexpectedly"))).toBe(true);
    expect(isTransientSegmentBrowserError(new Error("TypeScript compilation failed"))).toBe(false);

    let resetCount = 0;
    let attempts = 0;
    const recovered = await renderSegmentWithRetry({
      maxRetries: 2,
      retryDelayMs: 5,
      onRetryReset: () => {
        resetCount += 1;
      },
      run: async (attempt) => {
        attempts += 1;
        if (attempt < 2) throw new Error("Target closed");
        return "segment-ok";
      },
    });
    expect(recovered).toBe("segment-ok");
    expect(attempts).toBe(3);
    expect(resetCount).toBe(2);

    let nonTransientAttempts = 0;
    await expect(
      renderSegmentWithRetry({
        maxRetries: 2,
        retryDelayMs: 5,
        run: async () => {
          nonTransientAttempts += 1;
          throw new Error("Invalid custom shot prop");
        },
      }),
    ).rejects.toThrow(/Invalid custom shot prop/);
    expect(nonTransientAttempts).toBe(1);

    const abortController = new AbortController();
    abortController.abort();
    await expect(
      renderSegmentWithRetry({
        maxRetries: 2,
        signal: abortController.signal,
        run: async () => "never",
      }),
    ).rejects.toThrow();

    // Auto-async switch when storyboard exceeds 1800 frames and args.async is omitted.
    const root = makeTmp("af-auto-async-");
    const ctx = createMediaHandlers({ repoRoot: REPO_ROOT, dataRoot: path.join(root, "data") });
    closers.push(ctx.close);
    const projDir = path.join(root, "proj");
    const created = ctx.workspace.createProject({
      id: "long-mv-async",
      projectDir: projDir,
      name: "Long MV",
      category: "music_video",
      blankCustom: true,
    });
    ctx.workspace.updateStoryboard(created.id, {
      ...created.storyboard,
      fps: 30,
      shots: [
        {
          ...created.storyboard.shots[0]!,
          title: "Long Act",
          durationInFrames: 2100,
        },
      ],
    });
    const fakeJob = {
      jobId: "rjob-auto-1",
      projectId: created.id,
      kind: "final" as const,
      status: "queued" as const,
      phase: "queued" as const,
      progress: 0,
      renderedFrames: 0,
      totalFrames: 2100,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const origStart = ctx.renderer.startFinalRenderJob.bind(ctx.renderer);
    let capturedOpts: Record<string, unknown> | undefined;
    ctx.renderer.startFinalRenderJob = (_pid, opts) => {
      capturedOpts = opts as Record<string, unknown>;
      return fakeJob;
    };
    try {
      const res = (
        await ctx.handlers.render_media!({
          action: "final",
          projectId: created.id,
          concurrency: 2,
        })
      ).data as Record<string, any>;
      expect(res.async).toBe(true);
      expect(res.autoSwitchedToAsync).toBe(true);
      expect(res.totalFrames).toBe(2100);
      expect(res.job.jobId).toBe("rjob-auto-1");
      expect(capturedOpts?.concurrency).toBe(2);
    } finally {
      ctx.renderer.startFinalRenderJob = origStart;
    }
  });

  it("formats nested fetch Error.cause, invokes onSubmitted before polling, and handles in-flight dedupe + stale orphan cleanup", async () => {
    const causeErr = Object.assign(new Error("Headers Timeout Error"), {
      code: "UND_ERR_HEADERS_TIMEOUT",
    });
    const fetchErr = new TypeError("fetch failed", { cause: causeErr });
    const formatted = formatFetchErrorWithCause(fetchErr);
    expect(formatted).toContain("fetch failed");
    expect(formatted).toContain("UND_ERR_HEADERS_TIMEOUT");
    expect(formatted).toContain("Headers Timeout Error");

    // Local mock HTTP video server to verify real onSubmitted pre-poll persistence & polling.
    const root = makeTmp("af-http-diff-");
    const sampleMp4 = path.join(root, "sample.mp4");
    makeSyntheticMp4(sampleMp4, "0x334155", 0.4);
    const mp4Bytes = fs.readFileSync(sampleMp4);

    let submitCount = 0;
    let pollCount = 0;
    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/videos") {
        submitCount += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: `remote-job-${submitCount}`, status: "queued" }));
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/videos/remote-job-")) {
        pollCount += 1;
        if (pollCount === 1) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: "remote-job-1", status: "running" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "remote-job-1",
            status: "succeeded",
            video_url: `http://127.0.0.1:${(server.address() as { port: number }).port}/download/remote-job-1.mp4`,
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/download/")) {
        res.writeHead(200, { "Content-Type": "video/mp4" });
        res.end(mp4Bytes);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;

    const prevBase = process.env.TEST_W3_MOCK_HTTP_BASE_URL;
    const prevKey = process.env.TEST_W3_MOCK_HTTP_API_KEY;
    process.env.TEST_W3_MOCK_HTTP_BASE_URL = `http://127.0.0.1:${port}`;
    process.env.TEST_W3_MOCK_HTTP_API_KEY = "test-http-key";
    closers.push(() => {
      if (prevBase === undefined) delete process.env.TEST_W3_MOCK_HTTP_BASE_URL;
      else process.env.TEST_W3_MOCK_HTTP_BASE_URL = prevBase;
      if (prevKey === undefined) delete process.env.TEST_W3_MOCK_HTTP_API_KEY;
      else process.env.TEST_W3_MOCK_HTTP_API_KEY = prevKey;
    });

    const httpMod = createHttpApiVideoProviderModule({ pollIntervalMs: 20 });
    const provider = VideoProviderPluginSchema.parse({
      id: "mock-http-video",
      name: "Mock HTTP Video",
      kind: "http_api",
      enabled: true,
      isDefault: true,
      baseUrlEnv: "TEST_W3_MOCK_HTTP_BASE_URL",
      apiKeyEnv: "TEST_W3_MOCK_HTTP_API_KEY",
      endpointPath: "/videos",
      defaultModel: "mock-v1",
      timeoutSec: 30,
      modes: ["t2v", "i2v"],
      supportsNativeAudio: false,
    });

    const events: string[] = [];
    const outMp4 = path.join(root, "out-gen.mp4");
    const genRes = await httpMod.generate(
      provider,
      {
        prompt: "Pixel neon rain",
        mode: "t2v",
        outputPath: outMp4,
        onSubmitted: ({ providerJobId }) => {
          events.push(`submitted:${providerJobId}:polls=${pollCount}`);
        },
      },
      process.env,
    );
    expect(genRes.status).toBe("succeeded");
    expect(events).toEqual(["submitted:remote-job-1:polls=0"]);
    expect(pollCount).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(outMp4)).toBe(true);

    // Verify in-flight dedupe & stale orphan cleanup inside diffusion_video handler.
    const pluginsPath = writeMockVideoProviderRegistry(root, provider);

    const ctx = createMediaHandlers({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(root, "data"),
      legacyPluginsConfigPath: pluginsPath,
    });
    closers.push(ctx.close);
    const projDir = path.join(root, "proj-dedupe");
    ctx.workspace.createProject({
      id: "dedupe-proj",
      projectDir: projDir,
      name: "Dedupe Proj",
      category: "music_video",
      blankCustom: true,
    });

    // Seed 1) a stale orphan without providerJobId (>120s old), and 2) an active in-flight job with providerJobId.
    const diffusionDir = path.join(projDir, "diffusion");
    fs.mkdirSync(diffusionDir, { recursive: true });
    const ledger = new DiffusionJobLedger(diffusionDir);
    const staleTime = new Date(Date.now() - 180_000).toISOString();
    const freshTime = new Date().toISOString();

    // First run a dry submit (poll=false) to compute exact cacheKey via real ledger record!
    submitCount = 0;
    const initialQueued = (
      await ctx.handlers.media_produce!({
        action: "diffusion_video",
        projectId: "dedupe-proj",
        providerId: "mock-http-video",
        mode: "t2v",
        allowUnanchoredT2v: true,
        prompt: "Rainy bus stop neon reflection",
        poll: false,
      })
    ).data as Record<string, any>;
    expect(submitCount).toBe(1);
    const exactCacheKey = initialQueued.job.cacheKey as string;

    // Insert a stale orphan with the same cacheKey and NO providerJobId.
    ledger.upsert(
      DiffusionJobRecordSchema.parse({
        jobId: "orphan-no-pid",
        providerId: "mock-http-video",
        mode: "t2v",
        stage: "final",
        status: "running",
        prompt: "Rainy bus stop neon reflection",
        promptHash: sha256String("Rainy bus stop neon reflection"),
        cacheKey: exactCacheKey,
        createdAt: staleTime,
        updatedAt: staleTime,
      }),
    );

    // Calling diffusion_video again with poll=false MUST NOT submit a 2nd remote job; it resumes the active job and marks the stale orphan failed!
    const resumed = (
      await ctx.handlers.media_produce!({
        action: "diffusion_video",
        projectId: "dedupe-proj",
        providerId: "mock-http-video",
        mode: "t2v",
        allowUnanchoredT2v: true,
        prompt: "Rainy bus stop neon reflection",
        poll: false,
      })
    ).data as Record<string, any>;
    expect(submitCount).toBe(1);
    expect(resumed.resumedInFlight).toBe(true);
    expect(resumed.providerJobId).toBe("remote-job-1");
    expect(ledger.get("orphan-no-pid")?.status).toBe("failed");
    expect(freshTime.length).toBeGreaterThan(0);
  });

  it("supports diffusion_batch manifest resume, dependsOnShotId tail-frame chaining, and cycle detection", async () => {
    const root = makeTmp("af-diff-batch-");
    const sampleMp4 = path.join(root, "clip.mp4");
    makeSyntheticMp4(sampleMp4, "0x475569", 0.5);
    const mp4Bytes = fs.readFileSync(sampleMp4);

    const seenSubmits: Array<{ prompt?: string; hasFirstFrame: boolean }> = [];
    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/videos") {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
          seenSubmits.push({
            prompt: typeof parsed.prompt === "string" ? parsed.prompt : undefined,
            hasFirstFrame: Boolean(
              parsed.input_reference ||
                parsed.first_frame_image ||
                parsed.image_url ||
                parsed.first_frame ||
                parsed.image,
            ),
          });
          res.writeHead(200, { "Content-Type": "video/mp4" });
          res.end(mp4Bytes);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;

    const prevBatchBase = process.env.TEST_W3_MOCK_BATCH_BASE_URL;
    const prevBatchKey = process.env.TEST_W3_MOCK_BATCH_API_KEY;
    process.env.TEST_W3_MOCK_BATCH_BASE_URL = `http://127.0.0.1:${port}`;
    process.env.TEST_W3_MOCK_BATCH_API_KEY = "test-batch-key";
    closers.push(() => {
      if (prevBatchBase === undefined) delete process.env.TEST_W3_MOCK_BATCH_BASE_URL;
      else process.env.TEST_W3_MOCK_BATCH_BASE_URL = prevBatchBase;
      if (prevBatchKey === undefined) delete process.env.TEST_W3_MOCK_BATCH_API_KEY;
      else process.env.TEST_W3_MOCK_BATCH_API_KEY = prevBatchKey;
    });

    const provider = VideoProviderPluginSchema.parse({
      id: "mock-batch-http",
      name: "Mock Batch HTTP",
      kind: "http_api",
      enabled: true,
      isDefault: true,
      baseUrlEnv: "TEST_W3_MOCK_BATCH_BASE_URL",
      apiKeyEnv: "TEST_W3_MOCK_BATCH_API_KEY",
      endpointPath: "/videos",
      defaultModel: "mock-v1",
      timeoutSec: 30,
      modes: ["t2v", "i2v"],
      supportsNativeAudio: false,
      supportsFirstFrameDataUrl: true,
    });
    const pluginsPath = writeMockVideoProviderRegistry(root, provider);

    const ctx = createMediaHandlers({
      repoRoot: REPO_ROOT,
      dataRoot: path.join(root, "data"),
      legacyPluginsConfigPath: pluginsPath,
    });
    closers.push(ctx.close);
    const projDir = path.join(root, "proj-batch");
    ctx.workspace.createProject({
      id: "batch-proj",
      projectDir: projDir,
      name: "Batch Chain Proj",
      category: "music_video",
      blankCustom: true,
    });

    // 1. Cycle detection rejects circular dependsOnShotId immediately.
    await expect(
      ctx.handlers.media_produce!({
        action: "diffusion_batch",
        projectId: "batch-proj",
        shots: [
          { shotId: "s1", dependsOnShotId: "s2", prompt: "A" },
          { shotId: "s2", dependsOnShotId: "s1", prompt: "B" },
        ],
      }),
    ).rejects.toThrow(/Circular dependsOnShotId/i);

    // 2. Run chained batch: s2 depends on s1 (listed out of order to verify dependency scheduling!).
    const manifestPath = path.join(projDir, "diffusion", "custom-manifest.json");
    const run1 = (
      await ctx.handlers.media_produce!({
        action: "diffusion_batch",
        projectId: "batch-proj",
        providerId: "mock-batch-http",
        manifestPath,
        registerAsAsset: true,
        allowUnanchoredT2v: true,
        skipVerify: true,
        enableClipVisualCritic: false,
        enableKeyframeVisualCritic: false,
        shots: [
          { shotId: "s2", dependsOnShotId: "s1", prompt: "Shot 2 continuation" },
          { shotId: "s1", mode: "t2v", prompt: "Shot 1 opening" },
        ],
      })
    ).data as Record<string, any>;
    expect(run1.ok).toBe(true);
    expect(run1.succeeded).toBe(2);
    expect(run1.chainedCount).toBe(1);
    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(seenSubmits).toHaveLength(2);
    expect(seenSubmits[0]!.prompt).toContain("Shot 1 opening");
    expect(seenSubmits[1]!.prompt).toContain("Shot 2 continuation");
    expect(seenSubmits[1]!.hasFirstFrame).toBe(true);

    // 3. Re-run with same manifestPath & resume=true -> both shots resume from manifest with ZERO new HTTP calls!
    const run2 = (
      await ctx.handlers.media_produce!({
        action: "diffusion_batch",
        projectId: "batch-proj",
        providerId: "mock-batch-http",
        manifestPath,
        resume: true,
        skipVerify: true,
        enableClipVisualCritic: false,
        enableKeyframeVisualCritic: false,
        shots: [
          { shotId: "s2", dependsOnShotId: "s1", prompt: "Shot 2 continuation" },
          { shotId: "s1", mode: "t2v", prompt: "Shot 1 opening" },
        ],
      })
    ).data as Record<string, any>;
    expect(run2.ok).toBe(true);
    expect(run2.resumedCount).toBe(2);
    expect(seenSubmits).toHaveLength(2);
  });

  it("extracts stdout JSONL errors in codex-image, resizes images to exact target via Lanczos FFmpeg, and marks zero-credit video providers exhausted", () => {
    const jsonlStdout = [
      JSON.stringify({ type: "thread.started", thread_id: "thr_123" }),
      JSON.stringify({
        type: "error",
        error: { message: "HTTP 429 rate limit exceeded on image tool" },
      }),
    ].join("\n");
    const noisyStderr =
      'Command failed: C:\\Windows\\system32\\cmd.exe /d /s /c "codex.cmd exec ..."\nexit code 1';
    const extracted = extractCodexImageErrorDetail(jsonlStdout, noisyStderr, noisyStderr);
    expect(extracted).toContain("429 rate limit exceeded");
    expect(extracted).not.toContain("cmd.exe");

    // Live FFmpeg Lanczos alignment: 1672x941 -> 1920x1080.
    const root = makeTmp("af-codex-resize-");
    const pngPath = path.join(root, "plate.png");
    makeSolidPng(pngPath, 1672, 941);
    expect(probeImageDimensions(pngPath)).toBe("1672,941");
    expect(alignImageToTargetResolution(pngPath, 1920, 1080)).toBe(true);
    expect(probeImageDimensions(pngPath)).toBe("1920,1080");

    // Zero-credit provider readiness & roster selection.
    const exhaustedReadiness = resolveVideoProviderReadiness("ready", {
      credits: 0,
      warning: "0 credits left",
    });
    expect(exhaustedReadiness.status).toBe("exhausted");
    expect(exhaustedReadiness.available).toBe(false);
    expect(exhaustedReadiness.credits).toBe(0);

    const healthyReadiness = resolveVideoProviderReadiness("ready", { credits: 120 });
    expect(healthyReadiness.status).toBe("ready");
    expect(healthyReadiness.available).toBe(true);

    const pZero = VideoProviderPluginSchema.parse({
      id: "kling-cli",
      name: "Kling CLI",
      kind: "cli_agent",
      enabled: true,
      isDefault: true,
      timeoutSec: 300,
      modes: ["i2v"],
      supportsNativeAudio: false,
    });
    const pHealthy = VideoProviderPluginSchema.parse({
      id: "muse-video2",
      name: "Muse Video2",
      kind: "http_api",
      enabled: true,
      isDefault: false,
      timeoutSec: 300,
      modes: ["i2v"],
      supportsNativeAudio: false,
    });
    const roster = buildDiffusionProviderRoster({
      dataRoot: path.join(root, "data"),
      providers: [pZero, pHealthy],
      accountStatusByProvider: {
        "kling-cli": { credits: 0, status: "exhausted" },
        "muse-video2": { credits: 50, status: "ready" },
      },
    });
    expect(roster.activeVideoProviderId).toBe("muse-video2");
    expect(roster.providers.find((p) => p.providerId === "kling-cli")?.accountStatus).toBe(
      "exhausted",
    );
    expect(roster.providers.find((p) => p.providerId === "kling-cli")?.isActiveDefault).toBe(false);
    expect(roster.providers.find((p) => p.providerId === "muse-video2")?.isActiveDefault).toBe(
      true,
    );
  });

  it("caps LRC line duration with maxLineDurationMs, accepts cinema_letterbox preset, and auto-matches style-pixel-cinema-hd2d on demand", async () => {
    const lrc = ["[00:10.00]Long trailing line before 30s interlude", "[00:40.00]Next verse"].join(
      "\n",
    );
    const uncapped = parseLrcToCaptions(lrc, 60);
    expect(uncapped[0]!.endMs).toBe(40_000);
    const capped = parseLrcToCaptions(lrc, 60, { maxLineDurationMs: 10_000 });
    expect(capped[0]!.endMs).toBe(20_000);

    const root = makeTmp("af-letterbox-");
    const ctx = createMediaHandlers({ repoRoot: REPO_ROOT, dataRoot: path.join(root, "data") });
    closers.push(ctx.close);
    const projDir = path.join(root, "proj");
    ctx.workspace.createProject({
      id: "letterbox-proj",
      projectDir: projDir,
      name: "Pixel Letterbox MV",
      category: "music_video",
      blankCustom: true,
    });
    const lrcFile = path.join(root, "song.lrc");
    fs.writeFileSync(lrcFile, lrc, "utf8");
    const imported = (
      await ctx.handlers.audio_manage!({
        action: "import_lyrics",
        projectId: "letterbox-proj",
        sourcePath: lrcFile,
        lyricStylePreset: "cinema_letterbox",
      })
    ).data as Record<string, any>;
    expect(imported.project.storyboard.lyricStylePreset).toBe("cinema_letterbox");
    expect(() => StoryboardSchema.parse(imported.project.storyboard)).not.toThrow();

    // Pixel Cinema HD-2D style skill matches on pixel brief and stays unloaded on neutral brief!
    const skillSearchRoots = [
      "domains/video/skills/domain",
      "domains/video/skills/styles",
      "host/skills",
    ];
    const pixelResolved = resolveRoleTaskSkills({
      repoRoot: REPO_ROOT,
      targetDir: path.join(root, "staged-pixel"),
      domain: "video",
      role: "worker:video_shot_coder",
      taskBrief: "制作一支像素风 HD-2D 雨夜电影感 MV",
      skillSearchRoots,
      autoMatchStyles: true,
    });
    expect(pixelResolved.matchedStyleSkillIds).toContain("style-pixel-cinema-hd2d");

    const neutralResolved = resolveRoleTaskSkills({
      repoRoot: REPO_ROOT,
      targetDir: path.join(root, "staged-neutral"),
      domain: "video",
      role: "worker:video_shot_coder",
      taskBrief: "Create a clean corporate quarterly earnings chart animation",
      skillSearchRoots,
      autoMatchStyles: true,
    });
    expect(neutralResolved.matchedStyleSkillIds).not.toContain("style-pixel-cinema-hd2d");
  });
});
