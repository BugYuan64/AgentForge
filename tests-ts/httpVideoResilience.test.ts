import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type VideoProviderPlugin,
  VideoProviderPluginSchema,
} from "../domains/video/src/shared/contracts/index.js";
import {
  buildHttpVideoMultipartFormData,
  buildHttpVideoRequestPayload,
  createHttpApiVideoProviderModule,
  detectServerIgnoredFirstFrame,
  extractHttpVideoEnvelope,
} from "../domains/video/src/video-diffusion/httpVideoProvider.js";
import { classifyVideoProviderFailure } from "../domains/video/src/video-diffusion/videoGenRegistry.js";
import { classifyProviderNodeFailure } from "../platform/core/providerPool.js";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeHttpProvider(overrides: Partial<VideoProviderPlugin> = {}): VideoProviderPlugin {
  return VideoProviderPluginSchema.parse({
    id: "muse-test",
    name: "Muse Test",
    kind: "http_api",
    enabled: true,
    isDefault: false,
    optional: true,
    protocolVersion: "videocreator.video.v1",
    modes: ["t2v", "i2v", "first_last"],
    supportedResolutions: ["480p", "720p", "1080p"],
    defaultDraftResolution: "480p",
    defaultFinalResolution: "1080p",
    supportsNativeAudio: false,
    minDurationSec: 4,
    baseUrlEnv: "TEST_VIDEO_BASE_URL",
    apiKeyEnv: "TEST_VIDEO_API_KEY",
    defaultModel: "muse-video2",
    endpointPath: "/videos",
    statusPathTemplate: "/videos/{jobId}",
    contentPathTemplate: "/videos/{jobId}/content",
    timeoutSec: 60,
    notes: "",
    ...overrides,
  });
}

describe("HTTP video provider resilience (single firstFrameField, multipart, T2V echo, queue stall)", () => {
  it("defaults to single input_reference instead of duplicating base64, and honors firstFrameField overrides", () => {
    const dir = makeTmp("af-http-ref-");
    const imgPath = path.join(dir, "frame.png");
    fs.writeFileSync(
      imgPath,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]),
    );
    const input = {
      prompt: "Slow push in",
      mode: "i2v" as const,
      durationSec: 4,
      resolution: "1080p" as const,
      outputPath: path.join(dir, "out.mp4"),
      referencePaths: [{ role: "first_frame", path: imgPath }],
    };

    const defBody = buildHttpVideoRequestPayload(makeHttpProvider(), input, "muse-video2");
    expect(typeof defBody.input_reference).toBe("string");
    expect(defBody.first_frame_image).toBeUndefined();

    const altBody = buildHttpVideoRequestPayload(
      makeHttpProvider({ firstFrameField: "first_frame_image" }),
      input,
      "muse-video2",
    );
    expect(altBody.input_reference).toBeUndefined();
    expect(typeof altBody.first_frame_image).toBe("string");

    const bothBody = buildHttpVideoRequestPayload(
      makeHttpProvider({ firstFrameField: "both" }),
      input,
      "muse-video2",
    );
    expect(bothBody.input_reference).toBe(bothBody.first_frame_image);
  });

  it("builds standard multipart/form-data FormData with input_reference Blob", () => {
    const dir = makeTmp("af-http-mp-");
    const imgPath = path.join(dir, "frame.png");
    fs.writeFileSync(
      imgPath,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7]),
    );
    const { formData, cleanup } = buildHttpVideoMultipartFormData(
      makeHttpProvider({ requestFormat: "multipart" }),
      {
        prompt: "Gilded memory box",
        mode: "i2v",
        durationSec: 4,
        aspectRatio: "16:9",
        resolution: "1080p",
        outputPath: path.join(dir, "out.mp4"),
        referencePaths: [{ role: "first_frame", path: imgPath }],
      },
      "muse-video2",
    );
    try {
      expect(formData.get("model")).toBe("muse-video2");
      expect(formData.get("resolution")).toBe("1080p");
      expect(formData.get("seconds")).toBe("4");
      const refEntry = formData.get("input_reference");
      expect(refEntry).toBeInstanceOf(Blob);
    } finally {
      cleanup();
    }
  });

  it("detects silent server-side T2V downgrade echo from api_prompt", () => {
    const envMeta = extractHttpVideoEnvelope({
      id: "task_123",
      status: "queued",
      queue_elapsed: 0.0,
      progress: 10,
      updated_at: 1798139131,
      api_prompt:
        "全新文生视频创作（纯文本全新生成，严禁参考任何历史图片或上下文）：生成一个16:9视频",
    });
    expect(envMeta.queueElapsed).toBe(0);
    expect(envMeta.progress).toBe(10);
    expect(envMeta.updatedAt).toBe(1798139131);
    expect(detectServerIgnoredFirstFrame("i2v", true, envMeta.apiPrompt)).toBe(true);
    expect(detectServerIgnoredFirstFrame("i2v", true, "Animate from first frame smoothly")).toBe(
      false,
    );
    expect(detectServerIgnoredFirstFrame("t2v", false, envMeta.apiPrompt)).toBe(false);
  });

  it("aborts with UPSTREAM_QUEUE_STALLED when remote job stays queued with zero progress", async () => {
    const dir = makeTmp("af-http-stall-");
    const mod = createHttpApiVideoProviderModule({ pollIntervalMs: 20 });
    const provider = makeHttpProvider({ timeoutSec: 120, queueStallTimeoutSec: 60 });

    let fakeNow = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => {
      fakeNow += 25_000;
      return fakeNow;
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "POST") {
        return new Response(
          JSON.stringify({ id: "task_stuck", status: "queued", queue_elapsed: 0, progress: 10 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: "task_stuck",
          status: "queued",
          queue_elapsed: 0,
          progress: 10,
          updated_at: 1000,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    await expect(
      mod.generate(
        provider,
        {
          prompt: "Stalled job test",
          mode: "t2v",
          durationSec: 4,
          outputPath: path.join(dir, "out.mp4"),
        },
        { TEST_VIDEO_BASE_URL: "https://example.invalid/v1", TEST_VIDEO_API_KEY: "test-key" },
      ),
    ).rejects.toThrow(/UPSTREAM_QUEUE_STALLED/i);

    const classified = classifyVideoProviderFailure({
      errorMessage: "[UPSTREAM_QUEUE_STALLED] remained queued with no progress",
      operationKind: "poll",
    });
    expect(classified.code).toBe("TIMEOUT");
    expect(classified.retryableOnPoll).toBe(false);
    expect(classified.needsReconcile).toBe(true);
  });
});

describe("HTTP video provider running stalls", () => {
  type RunningMetrics = { progress?: number; queue_elapsed?: number };

  function startRunningJob(submitMetrics: RunningMetrics, polls: (RunningMetrics | "done")[]) {
    const id = "task_running";
    const outputPath = path.join(makeTmp("af-http-running-"), "out.mp4");
    const provider = makeHttpProvider({ renderTimeoutSec: 180, runningStallTimeoutSec: 60 });
    const mod = createHttpApiVideoProviderModule({ pollIntervalMs: 20 });
    let now = 1_000_000;
    let pollIndex = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "POST") {
        return Response.json({ id, status: "running", ...submitMetrics });
      }
      now += 35_000;
      const poll = polls[pollIndex++];
      if (poll === undefined) throw new Error("Unexpected status poll");
      if (poll === "done") {
        const mp4Header = Buffer.alloc(16);
        mp4Header.writeUInt32BE(mp4Header.length);
        mp4Header.write("ftypisom", 4);
        return new Response(mp4Header, { headers: { "content-type": "video/mp4" } });
      }
      return Response.json({ id, status: "running", ...poll });
    });
    const result = mod.generate(
      provider,
      { prompt: "Running job test", mode: "t2v", durationSec: 4, outputPath },
      { TEST_VIDEO_BASE_URL: "https://example.invalid/v1", TEST_VIDEO_API_KEY: "test-key" },
    );
    return { fetch, result };
  }

  it("aborts at the running stall threshold and classifies the stall as a hard outage", async () => {
    const stalled = { progress: 40, queue_elapsed: 52.2 };
    const { fetch, result } = startRunningJob(stalled, [stalled, stalled]);
    const error = await result.catch((error: unknown) => error);

    expect(error).toMatchObject({
      message: expect.stringContaining(
        "[UPSTREAM_RUNNING_STALLED] HTTP video provider 'muse-test' job 'task_running' remained running at progress=40% (queueElapsedSec=52.2) with no advancement for 70s.",
      ),
      details: {
        providerId: "muse-test",
        jobId: "task_running",
        errorCode: "TIMEOUT",
        providerStatus: "running",
        needsReconcile: true,
        retryable: false,
        retryableOnPoll: false,
      },
    });
    const hardOutage = { isHardOutage: true, isNodeFailure: true };
    expect(classifyProviderNodeFailure(error)).toMatchObject(hardOutage);
    expect(classifyProviderNodeFailure("[UPSTREAM_RUNNING_STALLED]")).toMatchObject(hardOutage);
    expect(classifyProviderNodeFailure({ code: "UPSTREAM_RUNNING_STALLED" })).toMatchObject(
      hardOutage,
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("completes when running polls omit progress after the submit response", async () => {
    const { fetch, result } = startRunningJob({ progress: 40 }, [{}, {}, "done"]);

    await expect(result).resolves.toMatchObject({ status: "succeeded", jobId: "task_running" });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("resets the running stall clock when progress advances from 20 to 50 to 100", async () => {
    const { fetch, result } = startRunningJob({ progress: 20 }, [
      { progress: 50 },
      { progress: 100 },
      "done",
    ]);

    await expect(result).resolves.toMatchObject({ status: "succeeded", jobId: "task_running" });
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});
