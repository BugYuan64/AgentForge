import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMediaHandlers } from "../../domains/video/src/mcp/server.js";
import type { Shot, Storyboard } from "../../domains/video/src/shared/contracts/index.js";
import { buildDefaultPluginRegistry } from "../../domains/video/src/shared/pluginRegistry.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import {
  resolveKeyCriticalShot,
  runClipVisualCriticGate,
  runKeyframeVisualCriticGate,
  shouldRunClipVisualCritic,
  shouldRunKeyframeVisualCritic,
} from "../../domains/video/src/video-diffusion/criticGate.js";
import { DiffusionJobLedger } from "../../domains/video/src/video-diffusion/jobLedger.js";
import { BUILT_IN_VIDEO_PROVIDER_TEMPLATES } from "../../domains/video/src/video-diffusion/videoGenProviders.js";
import { readDiffusionDefaults } from "../../platform/config/diffusionDefaultsStore.js";
import { prefersTopLevelRoles } from "../../platform/config/registryKernel.js";
import type { PlatformVisualReviewerExecutor } from "../../platform/roles/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeShot(id: string, shotRole: Shot["shotRole"]): Shot {
  return {
    id,
    kind: "template",
    componentId: "video_clip",
    durationInFrames: 90,
    shotRole,
    props: { title: "" },
  } as unknown as Shot;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("verify_clip default-on, critic gates, and plugins schemaVersion 4", () => {
  it("upgrades root plugins registry and defaults to schemaVersion 4 with top-level roles precedence", () => {
    const raw = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "agentforge.plugins.json"), "utf8"),
    ) as { schemaVersion: number };
    expect(raw.schemaVersion).toBe(4);
    expect(prefersTopLevelRoles(raw.schemaVersion)).toBe(true);

    const defaults = buildDefaultPluginRegistry(REPO_ROOT);
    expect(defaults.schemaVersion).toBe(4);
    expect(prefersTopLevelRoles(defaults.schemaVersion)).toBe(true);
  });

  it("enables keyframe critic by default only for opening, closing, and hero_action key shots", () => {
    const shots = [
      makeFakeShot("s1", "establishing"),
      makeFakeShot("s2", "detail_insert"),
      makeFakeShot("s3", "hero_action"),
      makeFakeShot("s4", "motif_callback"),
    ];
    const storyboard = { shots } as unknown as Storyboard;

    expect(resolveKeyCriticalShot({}, shots[0], storyboard)).toEqual({
      keyShot: true,
      reasons: ["opening"],
    });
    expect(resolveKeyCriticalShot({}, shots[1], storyboard)).toEqual({
      keyShot: false,
      reasons: [],
    });
    expect(resolveKeyCriticalShot({}, shots[2], storyboard)).toEqual({
      keyShot: true,
      reasons: ["hero_action"],
    });
    expect(resolveKeyCriticalShot({}, shots[3], storyboard)).toEqual({
      keyShot: true,
      reasons: ["closing"],
    });

    expect(shouldRunKeyframeVisualCritic({}, shots[0], storyboard).run).toBe(true);
    expect(shouldRunKeyframeVisualCritic({}, shots[1], storyboard).run).toBe(false);
    expect(shouldRunKeyframeVisualCritic({}, shots[2], storyboard).run).toBe(true);
    expect(shouldRunKeyframeVisualCritic({}, shots[3], storyboard).run).toBe(true);
    expect(
      shouldRunKeyframeVisualCritic({ enableKeyframeVisualCritic: false }, shots[0], storyboard)
        .run,
    ).toBe(false);
    expect(
      shouldRunKeyframeVisualCritic({ enableKeyframeVisualCritic: true }, shots[1], storyboard).run,
    ).toBe(true);
    expect(shouldRunKeyframeVisualCritic({ shotRole: "hero_action" }).run).toBe(true);
  });

  it("keeps single-clip multimodal fast review enableClipVisualCritic default ON", () => {
    expect(shouldRunClipVisualCritic({})).toBe(true);
    expect(shouldRunClipVisualCritic({ enableClipVisualCritic: true })).toBe(true);
    expect(shouldRunClipVisualCritic({ enableClipVisualCritic: false })).toBe(false);
  });

  it("routes keyframe and clip critics through defaultVisualReviewerRolePort and persists reviews", async () => {
    const dataRoot = makeTempDir("af-critic-gate-");
    const ws = new VideoWorkspace(dataRoot);
    const project = ws.createProject({ name: "critic-proj", theme: "obsidian-editorial" });
    const projectDir = ws.getProjectPaths(project.id).projectDir;

    const anchorPng = path.join(projectDir, "anchor.png");
    const stripPng = path.join(projectDir, "strip.png");
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    fs.writeFileSync(anchorPng, png1x1);
    fs.writeFileSync(stripPng, png1x1);

    const seenBriefs: string[] = [];
    const makeExecutor = (verdict: "approve" | "revise"): PlatformVisualReviewerExecutor => ({
      id: "mock-reviewer",
      kind: "deterministic_local",
      supportsMultimodal: true,
      async execute(req) {
        seenBriefs.push(req.prompt);
        const payload = {
          reviewId: `rev_${verdict}_${seenBriefs.length}`,
          domain: "media",
          projectId: project.id,
          round: 1,
          reviewerExecutor: "mock-reviewer",
          multimodalVerified: true,
          verdict,
          summary: `mock ${verdict}`,
          issues:
            verdict === "revise"
              ? [
                  {
                    targetId: "s1",
                    severity: "blocking",
                    category: "content",
                    message: "Helmet missing in anchor frame.",
                    suggestedFix: "Restore silver dragon helmet.",
                  },
                ]
              : [],
          affectedTargetIds: verdict === "revise" ? ["s1"] : [],
          createdAt: new Date().toISOString(),
        };
        fs.writeFileSync(req.outputFilePath, JSON.stringify(payload, null, 2), "utf8");
        return {
          ok: true,
          output: payload,
          rawText: JSON.stringify(payload),
        };
      },
    });

    const keyframeResult = await runKeyframeVisualCriticGate({
      repoRoot: REPO_ROOT,
      dataRoot,
      workspace: ws,
      projectId: project.id,
      projectDir,
      readLegacyConfig: () => buildDefaultPluginRegistry(REPO_ROOT),
      shotId: "s1",
      keyShotReasons: ["opening"],
      anchorPaths: [anchorPng],
      executorOverride: makeExecutor("revise"),
    });
    expect(keyframeResult.status).toBe("executed");
    expect(keyframeResult.roleInstance).toBe("video_keyframe_critic");
    expect(keyframeResult.verdict).toBe("revise");
    expect(keyframeResult.blockingIssueCount).toBe(1);

    const ledger = new DiffusionJobLedger(path.join(projectDir, "diffusion"));
    const now = new Date().toISOString();
    const job = ledger.upsert({
      jobId: "job-critic-1",
      providerId: "muse-video2",
      mode: "i2v",
      stage: "draft",
      status: "completed",
      promptHash: "abc",
      refHashes: {},
      cacheKey: "ck-1",
      createdAt: now,
      updatedAt: now,
    });
    const clipResult = await runClipVisualCriticGate({
      repoRoot: REPO_ROOT,
      dataRoot,
      workspace: ws,
      projectId: project.id,
      projectDir,
      readLegacyConfig: () => buildDefaultPluginRegistry(REPO_ROOT),
      job,
      stripPath: stripPng,
      anchorPaths: [anchorPng],
      executorOverride: makeExecutor("approve"),
    });
    expect(clipResult.status).toBe("executed");
    expect(clipResult.roleInstance).toBe("video_clip_critic");
    expect(clipResult.verdict).toBe("approve");
    expect(clipResult.stripSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(ws.listVisualReviews(project.id)).toHaveLength(2);
    expect(seenBriefs.some((p) => p.includes("video_keyframe_critic"))).toBe(true);
    expect(seenBriefs.some((p) => p.includes("video_clip_critic"))).toBe(true);

    const disabledCfg = buildDefaultPluginRegistry(REPO_ROOT);
    if (disabledCfg.roles?.visualReviewer) {
      disabledCfg.roles.visualReviewer.enabled = false;
    }
    const skipped = await runClipVisualCriticGate({
      repoRoot: REPO_ROOT,
      dataRoot,
      workspace: ws,
      projectId: project.id,
      projectDir,
      readLegacyConfig: () => disabledCfg,
      job,
      stripPath: stripPng,
    });
    expect(skipped.status).toBe("skipped_unavailable");
  });

  it("forces free deterministic verify_clip on draft stage without auto-retrying or polluting defaults", async () => {
    const fakeMp4 = Buffer.alloc(48, 0);
    fakeMp4.writeUInt32BE(24, 0);
    fakeMp4.write("ftypisom", 4, "ascii");
    let postCount = 0;
    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/videos") {
        postCount += 1;
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: `draft_job_${postCount}`,
              status: "completed",
              video_url: `http://127.0.0.1:${(server.address() as { port: number }).port}/media/draft.mp4`,
            }),
          );
        });
        return;
      }
      if (req.method === "GET" && req.url === "/media/draft.mp4") {
        res.writeHead(200, { "Content-Type": "video/mp4" });
        res.end(fakeMp4);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const prevBase = process.env.TEST_DEFAULT_VERIFY_BASE_URL;
    const prevKey = process.env.TEST_DEFAULT_VERIFY_API_KEY;
    process.env.TEST_DEFAULT_VERIFY_BASE_URL = `http://127.0.0.1:${port}/v1`;
    process.env.TEST_DEFAULT_VERIFY_API_KEY = "test-key";
    const dataRoot = makeTempDir("af-default-verify-");
    const projectDir = path.join(makeTempDir("af-default-verify-proj-"), "proj");
    const cfgPath = path.join(dataRoot, "plugins.json");
    const muse = {
      ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "muse-video2")!,
      enabled: true,
      baseUrlEnv: "TEST_DEFAULT_VERIFY_BASE_URL",
      apiKeyEnv: "TEST_DEFAULT_VERIFY_API_KEY",
      defaultModel: "muse-video2",
    };
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 4,
        mode: "headless_pluggable",
        imageProviders: [],
        videoProviders: [muse],
        modelingTools: [],
        browserCapture: [],
        audioTools: [],
        mediaTools: [],
        gameTools: [],
        engines: [],
        skills: [],
        assetPacks: [],
        workers: { enabled: false, executors: {} },
      }),
      "utf8",
    );
    const ctx = createMediaHandlers({
      repoRoot: REPO_ROOT,
      dataRoot,
      legacyPluginsConfigPath: cfgPath,
    });
    try {
      await ctx.handlers.media_project!({
        action: "create",
        projectId: "draft-verify-proj",
        projectDir,
        title: "Draft Verify",
        blankCustom: true,
      });
      const res = await ctx.handlers.media_produce!({
        action: "diffusion_video",
        projectId: "draft-verify-proj",
        projectDir,
        providerId: "muse-video2",
        mode: "t2v",
        prompt: "Draft check clip",
        durationSec: 5,
        stage: "draft",
      });
      const data = res.data as Record<string, any>;
      expect(postCount).toBe(1);
      expect(data.lastVerifySummary?.passed).toBe(false);
      expect(data.job?.verifySummary?.passed).toBe(false);
      expect(data.job?.verifiedAt).toBeDefined();
      expect(data.asset).toBeUndefined();
      expect(readDiffusionDefaults(dataRoot).videoProviders["muse-video2"]).toBeUndefined();
    } finally {
      ctx.close();
      server.close();
      if (prevBase === undefined) delete process.env.TEST_DEFAULT_VERIFY_BASE_URL;
      else process.env.TEST_DEFAULT_VERIFY_BASE_URL = prevBase;
      if (prevKey === undefined) delete process.env.TEST_DEFAULT_VERIFY_API_KEY;
      else process.env.TEST_DEFAULT_VERIFY_API_KEY = prevKey;
    }
  });
});
