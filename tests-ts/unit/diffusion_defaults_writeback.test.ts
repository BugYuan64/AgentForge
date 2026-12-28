import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaHandlers } from "../../domains/video/src/mcp/server.js";
import { buildReplicationDraft } from "../../domains/video/src/shared/replicationDraft.js";
import {
  buildDiffusionProviderRoster,
  resolveEffectiveDiffusionParams,
} from "../../domains/video/src/video-diffusion/diffusionDefaults.js";
import { DiffusionJobLedger } from "../../domains/video/src/video-diffusion/jobLedger.js";
import { BUILT_IN_VIDEO_PROVIDER_TEMPLATES } from "../../domains/video/src/video-diffusion/videoGenProviders.js";
import {
  DiffusionDefaultsStore,
  readDiffusionDefaults,
  resolveDiffusionDefaultsPath,
} from "../../platform/config/diffusionDefaultsStore.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];
const envBackup: Array<[string, string | undefined]> = [];

function makeTempDir(prefix = "af-diff-def-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setTempEnv(key: string, value: string | undefined): void {
  envBackup.push([key, process.env[key]]);
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function makeFakeMp4(): Buffer {
  const buf = Buffer.alloc(48, 0);
  buf.writeUInt32BE(24, 0);
  buf.write("ftypisom", 4, "ascii");
  buf.writeUInt32BE(512, 12);
  buf.write("isomiso2", 16, "ascii");
  return buf;
}

function writeMuseRegistry(
  dataRoot: string,
  baseUrlEnv = "TEST_MUSE_BASE_URL",
  apiKeyEnv = "TEST_MUSE_API_KEY",
  modelEnv = "TEST_MUSE_VIDEO_MODEL",
): string {
  const cfgPath = path.join(dataRoot, "plugins.json");
  const muse = {
    ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "muse-video2")!,
    enabled: true,
    // Mock server test verifies generic HTTP seed forwarding/inheritance.
    supportsSeed: true,
    baseUrlEnv,
    apiKeyEnv,
    modelEnv,
    defaultModel: "muse-video2",
  };
  const kling = {
    ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "kling-cli")!,
    enabled: false,
  };
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schemaVersion: 3,
      mode: "headless_pluggable",
      imageProviders: [],
      videoProviders: [kling, muse],
      modelingTools: [],
      browserCapture: [],
      audioTools: [],
      mediaTools: [],
      gameTools: [],
      engines: [],
      skills: [],
      assetPacks: [],
    }),
    "utf8",
  );
  return cfgPath;
}

function makeProposalBundle() {
  return {
    domain: "video" as const,
    briefSummary: "Race car midnight-to-canyon transition test",
    recommendedProposalId: "opt-a",
    comparisonSummary: "Compare whip-pan vs match-cut pacing",
    proposals: [
      {
        id: "opt-a",
        title: "Whip-Pan Match Cut",
        styleDirection: "35mm rain-soaked GT3 transitioning into red canyon open-wheel sunlight",
        flowStructure: ["Midnight expressway", "Rear-wing whip pan", "Canyon apex exit"],
        differentiators: ["Seamless vortex match cut", "Native audio engine shift"],
        toolingAndAssets: ["muse-video2"],
        tradeoffs: "Fast camera motion increases jitter warning threshold",
      },
      {
        id: "opt-b",
        title: "Slow-Burn Pit Exit",
        styleDirection:
          "High-contrast warm sodium garage reveal widening into desert tarmac horizon",
        flowStructure: ["Pit lane ignition", "Wheel blur wipe", "Desert straightaway"],
        differentiators: ["Calm tension build", "Longer hero hold"],
        toolingAndAssets: ["muse-video2"],
        tradeoffs: "Less explosive opening hook",
      },
      {
        id: "opt-c",
        title: "Overhead Drone Sweep",
        styleDirection:
          "Crisp architectural aerial tracking switching from wet highway to sandstone hairpin",
        flowStructure: ["Top-down expressway", "Bridge shadow wipe", "Hairpin chase"],
        differentiators: ["Strong track geometry", "Stable horizon lines"],
        toolingAndAssets: ["muse-video2"],
        tradeoffs: "Smaller hero vehicle silhouette",
      },
    ],
  };
}

afterEach(async () => {
  for (const srv of servers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (envBackup.length > 0) {
    const [key, prev] = envBackup.pop()!;
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Diffusion last-used defaults, proposal edits, async poll download & LWW write-back", () => {
  it("reports muse-video2 supportsNativeAudio=true and keeps defaultModel='muse-video2'", () => {
    const muse = BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "muse-video2")!;
    expect(muse.defaultModel).toBe("muse-video2");
    expect(muse.supportsNativeAudio).toBe(true);
  });

  it("enforces forbidden keys, secret scan, per-field LWW, seed auto write-back, and draft/final split", () => {
    const dataRoot = makeTempDir();
    const storePath = resolveDiffusionDefaultsPath(dataRoot);
    const store = new DiffusionDefaultsStore(storePath);

    expect(() =>
      store.recordVideoLastUsed({
        jobId: "j-bad",
        providerId: "muse-video2",
        stage: "draft",
        submittedAtMs: 1000,
        patch: { prompt: "must reject" } as never,
      }),
    ).toThrow(/forbidden field 'prompt'/i);

    expect(() =>
      store.recordVideoLastUsed({
        jobId: "j-sec",
        providerId: "muse-video2",
        stage: "draft",
        submittedAtMs: 1000,
        patch: { workflowId: "sk-1234567890abcdefghijklmnop" },
      }),
    ).toThrow(/secret/i);

    // Newer job B finishes first (durationSec=10, aspectRatio=9:16, seed=777, draft 480p)
    const wbB = store.recordVideoLastUsed({
      jobId: "job-b",
      providerId: "muse-video2",
      stage: "draft",
      submittedAtMs: 2000,
      patch: {
        model: "muse-video2",
        mode: "t2v",
        durationSec: 10,
        aspectRatio: "9:16",
        resolution: "480p",
        enableAudio: true,
        seed: 777,
      },
    });
    expect(wbB.ok).toBe(true);
    expect(wbB.updatedFields).toContain("seed");

    // Older job A finishes later (durationSec=5, but also supplies new field noWatermark=true)
    const wbA = store.recordVideoLastUsed({
      jobId: "job-a",
      providerId: "muse-video2",
      stage: "draft",
      submittedAtMs: 1000,
      patch: {
        durationSec: 5,
        noWatermark: true,
      },
    });
    expect(wbA.skippedFields).toContain("durationSec:stale_order");
    expect(wbA.updatedFields).toContain("noWatermark");

    // Draft-to-final promotion sets finalResolution=1080p WITHOUT overwriting draftResolution=480p
    store.recordVideoLastUsed({
      jobId: "job-c",
      providerId: "muse-video2",
      stage: "final",
      isDraftToFinal: true,
      submittedAtMs: 3000,
      patch: { resolution: "1080p" },
    });

    const loaded = store.read();
    expect(loaded.activeVideoProviderId).toBe("muse-video2");
    const museEntry = loaded.videoProviders["muse-video2"]!;
    expect(museEntry.params.durationSec).toBe(10);
    expect(museEntry.params.aspectRatio).toBe("9:16");
    expect(museEntry.params.seed).toBe(777);
    expect(museEntry.params.noWatermark).toBe(true);
    expect(museEntry.draftResolution).toBe("480p");
    expect(museEntry.finalResolution).toBe("1080p");
    expect(museEntry.lastStage).toBe("final");
  });

  it("prioritizes last_used over .env, surfaces envOverrideHint, and skips disabled active providers", () => {
    const dataRoot = makeTempDir();
    const store = new DiffusionDefaultsStore(resolveDiffusionDefaultsPath(dataRoot));
    store.recordVideoLastUsed({
      jobId: "job-1",
      providerId: "muse-video2",
      stage: "draft",
      submittedAtMs: 1000,
      patch: {
        model: "muse-video2",
        durationSec: 6,
        resolution: "480p",
        aspectRatio: "16:9",
      },
    });

    const muse = {
      ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "muse-video2")!,
      enabled: true,
    };
    const resolved = resolveEffectiveDiffusionParams({
      provider: muse,
      defaults: store.read(),
      env: { MUSE_VIDEO_MODEL: "other-env-model" },
      draftOnly: true,
    });
    expect(resolved.effective.model).toBe("muse-video2");
    expect(resolved.paramSources.model).toBe("last_used");
    expect(resolved.envOverrideHint).toMatch(/other-env-model/);

    const rosterDisabled = buildDiffusionProviderRoster({
      dataRoot,
      providers: [{ ...muse, enabled: false }],
      env: {},
    });
    expect(rosterDisabled.activeVideoProviderId).toBeUndefined();
    expect(rosterDisabled.activeSelectionSource).toBe("none");
  });

  it("hydrates proposals with diffusionRoster, updates without premature write-back, inherits into storyboard & compiled shots", async () => {
    const dataRoot = makeTempDir();
    const workRoot = makeTempDir("af-user-work-");
    const pluginsPath = writeMuseRegistry(dataRoot);
    const defaults = new DiffusionDefaultsStore(resolveDiffusionDefaultsPath(dataRoot));
    defaults.recordVideoLastUsed({
      jobId: "seed-job",
      providerId: "muse-video2",
      stage: "draft",
      submittedAtMs: 1000,
      patch: {
        model: "muse-video2",
        mode: "t2v",
        durationSec: 6,
        aspectRatio: "16:9",
        resolution: "480p",
        enableAudio: true,
        seed: 101,
      },
    });

    const ctx = createMediaHandlers({
      repoRoot: process.cwd(),
      dataRoot,
      legacyPluginsConfigPath: pluginsPath,
    });
    try {
      const saved = await ctx.handlers.media_ideation!({
        action: "save",
        projectId: "race-proj",
        bundle: makeProposalBundle(),
      });
      const savedData = saved.data as any;
      expect(savedData.diffusionRoster.activeVideoProviderId).toBe("muse-video2");
      expect(savedData.diffusionRoster.activeSelectionSource).toBe("last_used");
      expect(savedData.bundle.proposals[0].diffusionConfig.durationSec).toBe(6);
      expect(savedData.bundle.proposals[0].diffusionConfigSource.seed).toBe("last_used");

      // Edit proposal option: must NOT write back diffusion-defaults.json!
      const updated = await ctx.handlers.media_ideation!({
        action: "update",
        bundleId: savedData.id,
        optionId: "opt-a",
        diffusionConfig: { durationSec: 9, aspectRatio: "9:16", seed: 202 },
      });
      const updatedData = updated.data as any;
      expect(updatedData.defaultsWrittenBack).toBe(false);
      expect(updatedData.bundle.proposals[0].diffusionConfig.durationSec).toBe(9);
      expect(
        readDiffusionDefaults(dataRoot).videoProviders["muse-video2"]?.params.durationSec,
      ).toBe(6);

      // Invalid duration rejected honestly
      await expect(
        ctx.handlers.media_ideation!({
          action: "update",
          bundleId: savedData.id,
          optionId: "opt-a",
          diffusionConfig: { durationSec: 99 },
        }),
      ).rejects.toThrow(/durationSec=99/i);

      // Create project inherits diffusionConfig losslessly into storyboard.diffusionDefaults
      const created = await ctx.handlers.media_project!({
        action: "create",
        projectId: "race-proj",
        projectDir: path.join(workRoot, "race-proj"),
        title: "Race Test",
        blankCustom: true,
        proposalBundleId: savedData.id,
        proposalOptionId: "opt-a",
      });
      const createdData = created.data as any;
      expect(createdData.inheritedFromProposal.diffusionDefaults.durationSec).toBe(9);
      expect(createdData.project.storyboard.diffusionDefaults.aspectRatio).toBe("9:16");

      // Storyboard shot override via set_diffusion_params (still NO global write-back!)
      const shotId = createdData.project.storyboard.shots[0].id;
      await ctx.handlers.storyboard_manage!({
        action: "upsert_shot",
        projectId: "race-proj",
        shot: {
          ...createdData.project.storyboard.shots[0],
          visualDriver: "diffusion_t2v",
          durationInFrames: 270,
          metaPrompt: "Midnight GT3 whip pan into red canyon open-wheel car",
        },
      });
      const setShot = await ctx.handlers.storyboard_manage!({
        action: "set_diffusion_params",
        projectId: "race-proj",
        shotId,
        diffusionParams: { resolution: "720p", seed: 303 },
      });
      expect((setShot.data as any).defaultsWrittenBack).toBe(false);
      expect(readDiffusionDefaults(dataRoot).videoProviders["muse-video2"]?.params.seed).toBe(101);

      // Compile storyboard preserves all reusable params inside compiled-diffusion-shots.json
      const compiled = await ctx.handlers.prompt_manage!({
        action: "compile_storyboard",
        projectId: "race-proj",
        gateMode: "advisory",
      });
      const diffPath = (compiled.data as any).persistedDiffusionShotsPath as string;
      const diffJson = JSON.parse(fs.readFileSync(diffPath, "utf8"));
      expect(diffJson.shots[shotId]).toMatchObject({
        providerId: "muse-video2",
        model: "muse-video2",
        aspectRatio: "9:16",
        resolution: "720p",
        seed: 303,
        enableAudio: true,
      });

      // replicationDraft also preserves diffusion params in compiled-diffusion-shots.json
      const replDir = path.join(workRoot, "repl-proj");
      ctx.workspace.createProject({
        id: "repl-proj",
        projectDir: replDir,
        name: "Repl",
        blankCustom: true,
      });
      const fakeFrame = path.join(replDir, "f.png");
      fs.writeFileSync(fakeFrame, Buffer.from("89504e470d0a1a0a", "hex"));
      const draft = await buildReplicationDraft(
        ctx.workspace,
        "repl-proj",
        {
          schemaVersion: 1,
          breakdownId: "bd1",
          sourcePath: fakeFrame,
          sourceSha256: "a".repeat(64),
          createdAt: new Date().toISOString(),
          probe: {
            durationSec: 4,
            width: 1280,
            height: 720,
            fps: 30,
            nbFrames: 120,
            aspectRatio: "16:9",
            hasAudio: false,
          },
          sceneThreshold: 0.3,
          contactSheetPath: fakeFrame,
          contactSheetSha256: "b".repeat(64),
          globalVisualTokens: {
            aspectRatio: "16:9",
            dominantColors: ["#111111"],
            width: 1280,
            height: 720,
            meanLuma: 32,
            suggestedBackgroundHex: "#111111",
            suggestedAccentHex: "#ff4400",
            polarity: "dark",
            contrastScore: 80,
            compositionGrid3x3: [0.1, 0.1, 0.1, 0.2, 0.9, 0.2, 0.1, 0.1, 0.1],
            focalRegion: "center",
          },
          motionSamples: [],
          unverifiedItems: [],
          segments: [
            {
              index: 0,
              segmentId: "seg_01",
              startSec: 0,
              endSec: 4,
              durationSec: 4,
              startFrame: 0,
              endFrame: 120,
              durationInFrames: 120,
              boundarySource: "scdet",
              keyframePaths: { first: fakeFrame, mid: fakeFrame, last: fakeFrame },
              visualTokens: {
                aspectRatio: "16:9",
                dominantColors: ["#111111"],
                width: 1280,
                height: 720,
                meanLuma: 32,
                suggestedBackgroundHex: "#111111",
                suggestedAccentHex: "#ff4400",
                polarity: "dark",
                contrastScore: 80,
                compositionGrid3x3: [0.1, 0.1, 0.1, 0.2, 0.9, 0.2, 0.1, 0.1, 0.1],
                focalRegion: "center",
              },
              motion: {
                avgEnergy: 50,
                peakEnergy: 80,
                peakTimeSec: 2,
                pacingHint: "energetic",
                hasFreeze: false,
              },
              suggestedDriver: "diffusion_first_last",
            },
          ],
        },
        {
          mode: "diffusion",
          providerId: "muse-video2",
          autoSlicePacingVideos: false,
          segmentAnnotations: [
            {
              segmentId: "seg_01",
              model: "muse-video2",
              resolution: "720p",
              stage: "draft",
              aspectRatio: "16:9",
              enableAudio: true,
              seed: 404,
            },
          ],
        },
      );
      const replCompiled = JSON.parse(fs.readFileSync(draft.compiledDiffusionPath!, "utf8"));
      expect(replCompiled.shots.seg_01).toMatchObject({
        providerId: "muse-video2",
        model: "muse-video2",
        durationSec: 4,
        aspectRatio: "16:9",
        resolution: "720p",
        stage: "draft",
        enableAudio: true,
        seed: 404,
      });
    } finally {
      ctx.close();
    }
  });

  it("handles sync failure (no write-back), async poll=false (queued RC=0, no write-back yet), poll=true auto-download + clear error + write-back, and persistDefaults=false", async () => {
    const fakeMp4 = makeFakeMp4();
    let modeBehavior: "fail" | "async_ok" | "sync_ok" = "fail";
    let pollCounter = 0;
    const bodies: Array<Record<string, unknown>> = [];

    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/videos") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          if (modeBehavior === "fail") {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: "boom" } }));
            return;
          }
          if (modeBehavior === "async_ok") {
            res.writeHead(202, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id: "muse_async_1", status: "queued" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "muse_sync_1",
              status: "completed",
              video_url: `http://127.0.0.1:${port}/media/sync.mp4`,
            }),
          );
        });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/videos/muse_async_1") {
        pollCounter += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "muse_async_1",
            status: "completed",
            video_url: `http://127.0.0.1:${port}/media/async.mp4`,
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/media/")) {
        res.writeHead(200, { "Content-Type": "video/mp4" });
        res.end(fakeMp4);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    setTempEnv("TEST_MUSE_BASE_URL", `http://127.0.0.1:${port}/v1`);
    setTempEnv("TEST_MUSE_API_KEY", "test-key-xyz");
    setTempEnv("TEST_MUSE_VIDEO_MODEL", "muse-video2");

    const dataRoot = makeTempDir();
    const projectDir = path.join(makeTempDir("af-muse-proj-"), "race-e2e");
    const pluginsPath = writeMuseRegistry(dataRoot);
    const ctx = createMediaHandlers({
      repoRoot: process.cwd(),
      dataRoot,
      legacyPluginsConfigPath: pluginsPath,
    });
    try {
      await ctx.handlers.media_project!({
        action: "create",
        projectId: "race-e2e",
        projectDir,
        title: "Race E2E",
        blankCustom: true,
      });

      // 1. Failing sync call must NOT write back defaults
      modeBehavior = "fail";
      await expect(
        ctx.handlers.media_produce!({
          action: "diffusion_video",
          projectId: "race-e2e",
          projectDir,
          providerId: "muse-video2",
          mode: "t2v",
          prompt: "GT3 canyon run",
          durationSec: 6,
          aspectRatio: "16:9",
          resolution: "480p",
          draftOnly: true,
          enableAudio: true,
          seed: 55,
        }),
      ).rejects.toThrow();
      expect(readDiffusionDefaults(dataRoot).videoProviders["muse-video2"]).toBeUndefined();

      // 2. Async poll=false returns queued (no throw!), records targetOutputPath + model + writebackContext, and does NOT write back yet
      modeBehavior = "async_ok";
      const submitRes = await ctx.handlers.media_produce!({
        action: "diffusion_video",
        projectId: "race-e2e",
        projectDir,
        providerId: "muse-video2",
        mode: "t2v",
        prompt: "GT3 canyon run",
        durationSec: 8,
        aspectRatio: "16:9",
        resolution: "480p",
        draftOnly: true,
        enableAudio: true,
        seed: 88,
        poll: false,
      });
      const submitData = submitRes.data as any;
      expect(submitData.queued).toBe(true);
      expect(submitData.targetOutputPath).toMatch(/\.mp4$/);
      expect(submitData.job.model).toBe("muse-video2");
      expect(submitData.job.error).toBeUndefined();
      expect(readDiffusionDefaults(dataRoot).videoProviders["muse-video2"]).toBeUndefined();

      // Inject stale error manually to verify poll clears it on completion
      const ledger = new DiffusionJobLedger(path.join(projectDir, "diffusion"));
      ledger.upsert({
        ...submitData.job,
        error: "stale queued error",
        updatedAt: new Date().toISOString(),
      });

      // 3. diffusion_status(poll=true) downloads MP4, validates sha256, clears error, writes back frozen params
      const pollRes = await ctx.handlers.media_produce!({
        action: "diffusion_status",
        projectId: "race-e2e",
        projectDir,
        jobId: submitData.jobId,
        poll: true,
        skipVerify: true,
        persistGlobalDefaults: true,
      });
      const pollData = pollRes.data as any;
      expect(pollCounter).toBe(1);
      expect(pollData.job.status).toBe("completed");
      expect(pollData.job.error).toBeUndefined();
      expect(pollData.job.outputPath).toBe(submitData.targetOutputPath);
      expect(pollData.job.outputSha256).toHaveLength(64);
      expect(fs.readFileSync(pollData.job.outputPath).equals(fakeMp4)).toBe(true);
      expect(pollData.defaultsWriteback.ok).toBe(true);

      const afterAsync = readDiffusionDefaults(dataRoot);
      expect(afterAsync.activeVideoProviderId).toBe("muse-video2");
      expect(afterAsync.videoProviders["muse-video2"]?.params).toMatchObject({
        model: "muse-video2",
        mode: "t2v",
        durationSec: 8,
        aspectRatio: "16:9",
        enableAudio: true,
        seed: 88,
      });
      expect(afterAsync.videoProviders["muse-video2"]?.draftResolution).toBe("480p");

      // 4. Subsequent sync call overriding ONLY aspectRatio preserves durationSec=8, seed=88, enableAudio=true
      modeBehavior = "sync_ok";
      const syncRes = await ctx.handlers.media_produce!({
        action: "diffusion_video",
        projectId: "race-e2e",
        projectDir,
        mode: "t2v",
        prompt: "Desert drift test",
        aspectRatio: "9:16",
        draftOnly: true,
        skipVerify: true,
        persistGlobalDefaults: true,
      });
      expect((syncRes.data as any).defaultsWriteback.ok).toBe(true);
      expect(bodies.at(-1)?.durationSec ?? bodies.at(-1)?.seconds).toBe(8);
      expect(bodies.at(-1)?.seed).toBe(88);
      expect(bodies.at(-1)?.aspect_ratio).toBe("9:16");
      expect(bodies.at(-1)?.enable_audio).toBe(true);

      const afterPartial = readDiffusionDefaults(dataRoot).videoProviders["muse-video2"]!;
      expect(afterPartial.params).toMatchObject({
        durationSec: 8,
        aspectRatio: "9:16",
        enableAudio: true,
        seed: 88,
      });

      // 5. persistDefaults=false leaves global defaults untouched
      await ctx.handlers.media_produce!({
        action: "diffusion_video",
        projectId: "race-e2e",
        projectDir,
        mode: "t2v",
        prompt: "One-off experiment",
        aspectRatio: "1:1",
        durationSec: 4,
        persistDefaults: false,
        skipVerify: true,
      });
      expect(
        readDiffusionDefaults(dataRoot).videoProviders["muse-video2"]?.params.aspectRatio,
      ).toBe("9:16");
      expect(
        readDiffusionDefaults(dataRoot).videoProviders["muse-video2"]?.params.durationSec,
      ).toBe(8);
    } finally {
      ctx.close();
    }
  });
});
