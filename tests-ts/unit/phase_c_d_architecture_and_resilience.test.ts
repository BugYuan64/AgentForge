import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMediaMcpServer } from "../../domains/video/src/mcp/server.js";
import { verifyDraftFinalConsistency } from "../../domains/video/src/shared/clipVerify.js";
import {
  BeatIntentSchema,
  PluginRegistryConfigSchema,
  ReferenceImageRoleSchema,
  ShotScaleSchema,
  StoryboardSchema,
  StyleBibleSchema,
  VisualDriverSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import { analyzeStoryboardDirection } from "../../domains/video/src/shared/directorAdvisories.js";
import { sha256File } from "../../domains/video/src/shared/hash.js";
import {
  buildDefaultAssetPacks,
  resolveRuntimeToolCommand,
} from "../../domains/video/src/shared/pluginRegistry.js";
import {
  compilePromptBlueprint,
  findBareIndexReferences as mediaFindBareIndex,
  hasAntiLeakageClause as mediaHasAntiLeakage,
  registerPromptSubCompilers,
  resetPromptSubCompilers,
} from "../../domains/video/src/shared/promptCompiler/index.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { runBatchRender } from "../../domains/video/src/video-code/batch.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import type { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import { compileCinematicMotionBlueprint } from "../../domains/video/src/video-diffusion/cinematicMotion.js";
import {
  assertDiffusionBudget,
  executeWithDiffusionResilience,
} from "../../domains/video/src/video-diffusion/diffusionService.js";
import { DiffusionJobLedger, hashText } from "../../domains/video/src/video-diffusion/jobLedger.js";
import { VideoDiffusionDomainAdapter } from "../../domains/video/src/video-diffusion/videoDiffusionAdapter.js";
import {
  BUILT_IN_VIDEO_PROVIDER_TEMPLATES,
  VIDEO_DIFFUSION_CAPABILITY,
} from "../../domains/video/src/video-diffusion/videoGenProviders.js";
import {
  classifyVideoProviderFailure,
  createDefaultVideoGenProviderRegistry,
  queryKlingTaskStatus,
  queryKlingWhoAmI,
  VideoGenExecutionError,
} from "../../domains/video/src/video-diffusion/videoGenRegistry.js";
import {
  CreationProjectSchema,
  PlanTaskRecordSchema,
  PromptBeatIntentSchema,
  PromptRefRoleSchema,
  PromptShotScaleSchema,
  VideoVisualDriverSchema,
} from "../../platform/contracts/index.js";
import { WorkerCircuitBreaker } from "../../platform/executors/circuitBreaker.js";
import { BUILT_IN_PLAN_TEMPLATES } from "../../platform/orchestration/planTemplates.js";
import {
  adaptPromptForTarget,
  findBareIndexReferences as platformFindBareIndex,
  hasAntiLeakageClause as platformHasAntiLeakage,
} from "../../platform/prompt/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(prefix = "af-cd-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMinimalMp4Bytes(): Buffer {
  return Buffer.from("\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp41", "binary");
}

function makeMockKlingScript(dir: string, scriptBody: string): string {
  const jsFile = path.join(dir, "mock-kling.mjs");
  fs.writeFileSync(jsFile, scriptBody, "utf8");
  if (process.platform === "win32") {
    const cmdFile = path.join(dir, "mock-kling.cmd");
    fs.writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, "utf8");
    return cmdFile;
  }
  const shFile = path.join(dir, "mock-kling.sh");
  fs.writeFileSync(shFile, `#!/usr/bin/env sh\n"${process.execPath}" "${jsFile}" "$@"\n`, "utf8");
  fs.chmodSync(shFile, 0o755);
  return shFile;
}

function makeColorMp4(outputPath: string, color: string, width = 320, height = 180): void {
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
      `color=c=${color}:s=${width}x${height}:r=15:d=1.0`,
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      outputPath,
    ],
    { windowsHide: true },
  );
}

afterEach(() => {
  resetPromptSubCompilers();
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

describe("Phase C — Schema unification, shared linter, Track B completeness, methodology packs & advisories", () => {
  it("reuses platform prompt schemas and linter functions cleanly without drift", () => {
    expect(ShotScaleSchema).toBe(PromptShotScaleSchema);
    expect(BeatIntentSchema).toBe(PromptBeatIntentSchema);
    expect(VisualDriverSchema).toBe(VideoVisualDriverSchema);
    expect(ReferenceImageRoleSchema.options).toEqual(
      PromptRefRoleSchema.options.filter((role) => role !== "audio_ref"),
    );
    expect(mediaHasAntiLeakage).toBe(platformHasAntiLeakage);
    expect(mediaFindBareIndex).toBe(platformFindBareIndex);

    const parsedBible = StyleBibleSchema.parse({
      worldMedium: "woodblock ink on hemp paper",
      thematicLens: "autumn exile",
      microSurface: "visible cotton fibers",
      entityTruths: [{ id: "e1", description: "jade flute", forbiddenEffects: ["neon"] }],
      entityLedger: [{ id: "e2", description: "bamboo hat", kind: "prop" }],
    });
    expect(parsedBible.genreGrammar).toBeUndefined();
    expect(parsedBible.entityTruths?.[0]?.id).toBe("e1");
    expect(parsedBible.entityLedger?.[0]?.id).toBe("e2");
  });

  it("renders all 13 Track B StyleBible fields, gates soundPalette on supportsNativeAudio, and resolves detached methodology packs", () => {
    const blueprint = {
      track: "cinematic_motion" as const,
      title: "Lantern Crossing",
      totalDurationSec: 4,
      targetModelMode: "first_last_frame" as const,
      segments: [
        {
          timeRange: "0.0-4.0s",
          cameraRule: "slow dolly push at 35mm",
          actionAndImpact: "A wooden skiff glides across misty water toward a single pier lantern.",
        },
      ],
    };
    const styleBible = StyleBibleSchema.parse({
      worldMedium: "ink and mineral pigment",
      thematicLens: "quiet nocturnal passage",
      genreGrammar: ["poetic", "narrative_drama"],
      microSurface: "raw rice paper fibers",
      lightingArchitecture: "single warm rim against cool fog fill",
      opticalLook: "vintage anamorphic halation",
      motionTexture: "measured silk-like drift",
      stepOnFrames: 2,
      soundPalette: "hollow wooden oar splash and distant bell",
      colorScript: [
        {
          actId: "act-1",
          label: "Departure",
          palette: ["#1e2b3a", "#e8b366"],
          mood: "hushed",
          lighting: "moonlit key",
        },
        {
          actId: "act-2",
          label: "Crossing",
          palette: ["#101820", "#d9822b"],
          mood: "tense",
          lighting: "flickering lantern",
        },
      ],
      entityLedger: [
        {
          id: "skiff",
          label: "Cedar Skiff",
          kind: "prop",
          description: "dark oiled hull with brass bow ring",
          state: "wet deck",
          forbiddenEffects: ["electric glow"],
          noPersistentBodyVfx: true,
          allowedTriggerSources: ["water wake"],
        },
      ],
      antiDriftNegatives: ["plastic skin sheen"],
    });

    const silentOut = compileCinematicMotionBlueprint(blueprint, {
      repoRoot,
      styleBible,
      supportsNativeAudio: false,
    });
    for (const token of [
      "quiet nocturnal passage",
      "poetic、narrative_drama",
      "raw rice paper fibers",
      "single warm rim against cool fog fill",
      "vintage anamorphic halation",
      "measured silk-like drift",
      "2帧一拍",
      "Departure(act-1)",
      "Crossing(act-2)",
      "moonlit key",
      "Cedar Skiff",
      "plastic skin sheen",
      "electric glow",
    ]) {
      expect(silentOut.prompt, `missing '${token}' in Track B prompt`).toContain(token);
    }
    expect(silentOut.prompt).not.toContain("hollow wooden oar splash");
    expect(silentOut.negativePrompt).toContain("plastic skin sheen");
    expect(silentOut.negativePrompt).toContain("electric glow");

    const audioOut = compileCinematicMotionBlueprint(blueprint, {
      repoRoot,
      styleBible,
      supportsNativeAudio: true,
    });
    expect(audioOut.prompt).toContain("hollow wooden oar splash");

    // Detached methodologyPackDir override works even when repoRoot has no examples/ folder
    const detachedRoot = makeTempDir("af-cd-detached-");
    const detachedPack = compileCinematicMotionBlueprint(
      { ...blueprint, styleSkin: "ink_wash" },
      {
        repoRoot: detachedRoot,
        methodologyPackDir: path.join(
          repoRoot,
          "domains/video/presets/methodology-packs/cinematic-motion",
        ),
      },
    );
    expect(detachedPack.metadata.loadedPacks).toContain("impact-macros");

    const packs = buildDefaultAssetPacks();
    expect(packs.find((p) => p.id === "builtin-methodology-packs")?.enabled).toBe(false);

    // Injectable sub-compiler registration works cleanly
    registerPromptSubCompilers({
      cinematicMotion: () => ({
        prompt: "INJECTED_TRACK_B",
        negativePrompt: "",
        lintIssues: [],
        metadata: { injected: true },
      }),
    });
    expect(compilePromptBlueprint(blueprint, { repoRoot }).prompt).toBe("INJECTED_TRACK_B");
  });

  it("uses CJK deindex guidance and avoids duplicate English notes on Chinese prompts", () => {
    const adaptedCjk = adaptPromptForTarget(
      {
        domain: "video",
        targetProviderId: "kling",
        positivePrompt: "暮色中的竹林石桥，雾气缓缓流动。",
        negativePrompt: "",
        referenceBindings: [],
        adaptationsApplied: [],
        lintIssues: [],
        executionTokens: {
          forDiffusion: { conciseStyleDirectives: [], antiDriftNegatives: [] },
          forRemotion: { paletteTokens: [] },
          forBlender: { bsdfGuidance: [] },
          forGodot: { gameFeelTokens: [] },
          forVisualReviewer: [],
        },
        structuredPayload: {},
        createdAt: new Date().toISOString(),
      },
      {
        providerId: "kling",
        domain: "video",
        acceptedInputs: ["text"],
        promptCharLimit: 2000,
        negativeCharLimit: 0,
        supportedRefRoles: [],
        deindexRequired: true,
        supportsNativeAudio: false,
        supportsExactTypography: false,
        preferredLanguage: "zh",
      },
    );
    expect(adaptedCjk.positivePrompt).toContain("禁止使用裸图号");
    expect(adaptedCjk.positivePrompt).not.toContain("Note:");

    const already = adaptPromptForTarget(
      {
        ...adaptedCjk,
        positivePrompt: "画面保持去编号的具体视觉属性描述。",
        adaptationsApplied: [],
      },
      {
        providerId: "kling",
        domain: "video",
        acceptedInputs: ["text"],
        promptCharLimit: 2000,
        negativeCharLimit: 0,
        supportedRefRoles: [],
        deindexRequired: true,
        supportsNativeAudio: false,
        supportsExactTypography: false,
        preferredLanguage: "zh",
      },
    );
    expect(already.adaptationsApplied).not.toContain("deindex_guidance_added");
  });

  it("emits diffusion-aware director advisories and suppresses false positives for t2v and dynamic holds", () => {
    const sb = StoryboardSchema.parse({
      schemaVersion: 1,
      title: "Diffusion Advisory Check",
      category: "cinematic_short",
      fps: 30,
      width: 1920,
      height: 1080,
      enableCompositionAudio: false,
      shots: [
        {
          id: "s-t2v",
          title: "Text to Video Sweep",
          kind: "template",
          componentId: "video_clip",
          durationInFrames: 240, // 8s -> >6s hold AND outside [3, 6] provider range
          visualDriver: "diffusion_t2v",
          cameraMove: "slow_push",
          subtitlePolicy: "inherit",
          notes: "请在画面内文字写出标题",
          props: {},
        },
        {
          id: "s-fl",
          title: "First Last Missing Anchors",
          kind: "template",
          componentId: "video_clip",
          durationInFrames: 120,
          visualDriver: "diffusion_first_last",
          props: {},
        },
        {
          id: "s-full",
          title: "Full Ref Unavailable",
          kind: "template",
          componentId: "video_clip",
          durationInFrames: 120,
          visualDriver: "diffusion_full_ref",
          props: {},
        },
      ],
    });
    const advisories = analyzeStoryboardDirection(sb, {
      projectReferences: [],
      videoProviders: [
        {
          id: "mock-p",
          enabled: true,
          modes: ["t2v", "first_last"],
          durationRangeSec: [3, 6],
          supportsNativeAudio: true,
        },
      ],
    });
    const codes = new Set(advisories.map((a) => a.code));
    expect(codes.has("diffusion_duration_out_of_provider_range")).toBe(true);
    expect(codes.has("diffusion_missing_required_anchor")).toBe(true);
    expect(codes.has("diffusion_provider_unavailable_fallback")).toBe(true);
    expect(codes.has("diffusion_native_audio_unmixed")).toBe(true);
    expect(codes.has("diffusion_text_in_frame_conflict")).toBe(true);
    expect(
      advisories.some((a) => a.code === "long_static_hold" && a.shotIds.includes("s-t2v")),
    ).toBe(false);
    expect(
      advisories.some((a) => a.code === "missing_scene_reference" && a.shotIds.includes("s-t2v")),
    ).toBe(false);
  });
});

describe("Phase D — Error classification, who_am_i, poll, breaker, budgets, DAG & batch resume", () => {
  it("classifies video provider failures accurately and strips secrets in queryKlingWhoAmI", async () => {
    expect(
      classifyVideoProviderFailure({ errorMessage: "HTTP 429 Too Many Requests retry-after: 7" }),
    ).toMatchObject({ code: "RATE_LIMITED", retryable: true, retryAfterSec: 7 });
    expect(
      classifyVideoProviderFailure({ stdout: "QUOTA_EXHAUSTED resets in 2 hours" }),
    ).toMatchObject({ code: "QUOTA_EXHAUSTED", retryable: false, resetHint: "2 hours" });
    expect(classifyVideoProviderFailure({ errorMessage: "401 Unauthorized" })).toMatchObject({
      code: "AUTH_ERROR",
      retryable: false,
    });
    expect(classifyVideoProviderFailure({ stderr: "policy violation nsfw" })).toMatchObject({
      code: "CONTENT_FILTERED",
      retryable: false,
    });
    expect(
      classifyVideoProviderFailure({
        errorMessage: "HTTP 503 Bad Gateway",
        operationKind: "submit",
      }),
    ).toMatchObject({
      code: "TRANSIENT",
      retryable: false,
      needsReconcile: true,
    });
    expect(
      classifyVideoProviderFailure({ errorMessage: "HTTP 503 Bad Gateway", operationKind: "poll" }),
    ).toMatchObject({
      code: "TRANSIENT",
      retryable: true,
    });

    const dir = makeTempDir("af-cd-whoami-");
    const mockCli = makeMockKlingScript(
      dir,
      `
      import fs from "node:fs";
      const args = process.argv.slice(2);
      if (args[0] === "who_am_i") {
        console.log(JSON.stringify({
          ok: true,
          body: {
            region: "cn",
            account: "creator-demo",
            credits: 420,
            apiKey: "MUST_STRIP",
            models: [{ id: "kling-v4-5" }, "kling-omni"]
          }
        }));
      } else if (args[0] === "query_tasks") {
        const outIdx = args.indexOf("--output");
        if (outIdx >= 0 && args[outIdx + 1]) {
          fs.writeFileSync(args[outIdx + 1], Buffer.from("\\x00\\x00\\x00\\x18ftypisom\\x00\\x00\\x02\\x00isommp41", "binary"));
        }
        console.log(JSON.stringify({
          ok: true,
          body: {
            generationId: args[1],
            status: "COMPLETED",
            works: [{ workRef: "work-poll-1", canUpscaleFinal: true, sampleInfo: { width: 854 } }]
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
    const who = await queryKlingWhoAmI(provider);
    expect(who).toMatchObject({
      ok: true,
      region: "cn",
      account: "creator-demo",
      credits: 420,
      models: ["kling-v4-5", "kling-omni"],
    });
    expect(JSON.stringify(who)).not.toContain("MUST_STRIP");

    const polledFile = path.join(dir, "polled.mp4");
    const statusRes = await queryKlingTaskStatus(provider, "gen-poll-1", process.env, polledFile);
    expect(statusRes).toMatchObject({
      status: "succeeded",
      jobId: "gen-poll-1",
      workRef: "work-poll-1",
      canUpscaleFinal: true,
      outputPath: polledFile,
    });

    // Real MCP diffusion_status(poll: true) end-to-end against mock kling script
    const dataRoot = makeTempDir("af-cd-poll-mcp-");
    const ws = new VideoWorkspace(dataRoot);
    ws.createProject({ id: "poll-proj", name: "Poll Proj", templateId: "tpl-product-promo" });
    const ledger = new DiffusionJobLedger(
      path.join(ws.getProjectPaths("poll-proj").projectDir, "diffusion"),
    );
    const now = new Date().toISOString();
    ledger.upsert({
      jobId: "j-poll",
      providerId: "kling-cli",
      providerJobId: "gen-poll-1",
      mode: "i2v",
      stage: "draft",
      promptHash: hashText("wave"),
      refHashes: {},
      cacheKey: "ck-poll",
      outputPath: path.join(ws.getProjectPaths("poll-proj").projectDir, "diffusion", "j-poll.mp4"),
      status: "running",
      createdAt: now,
      updatedAt: now,
    });
    const pluginsFile = path.join(dataRoot, "plugins.json");
    fs.writeFileSync(pluginsFile, JSON.stringify({ videoProviders: [provider] }));
    const { server } = createMediaMcpServer({
      dataRoot,
      repoRoot,
      legacyPluginsConfigPath: pluginsFile,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "poll-client", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const res = await client.callTool({
        name: "media_produce",
        arguments: {
          action: "diffusion_status",
          projectId: "poll-proj",
          jobId: "j-poll",
          poll: true,
        },
      });
      const payload = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
      expect(payload.job.status).toBe("completed");
      expect(payload.job.workRef).toBe("work-poll-1");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("retries transient rate-limit failures, trips circuit breaker on HTTP 429, and enforces diffusion budget caps", async () => {
    const breaker = new WorkerCircuitBreaker();
    let calls = 0;
    const retried = await executeWithDiffusionResilience(
      { id: "kling-cli" },
      "kling-v4-5",
      async () => {
        calls++;
        if (calls === 1) {
          throw new VideoGenExecutionError("HTTP 429", {
            errorCode: "RATE_LIMITED",
            retryable: true,
            retryAfterSec: 0,
          });
        }
        return "ok";
      },
      { circuitBreaker: breaker, maxRetries: 1, baseBackoffMs: 10 },
    );
    expect(retried).toBe("ok");
    expect(calls).toBe(2);
    expect(breaker.check("kling-cli", "kling-v4-5").open).toBe(false);

    // Non-retryable trip leaves circuit open for instant fail-fast
    await expect(
      executeWithDiffusionResilience(
        { id: "kling-cli" },
        "kling-v4-5",
        async () => {
          throw new VideoGenExecutionError("HTTP 403 Forbidden", {
            errorCode: "AUTH_ERROR",
            retryable: false,
          });
        },
        { circuitBreaker: breaker, maxRetries: 0 },
      ),
    ).rejects.toThrow(/403/);
    await expect(
      executeWithDiffusionResilience({ id: "kling-cli" }, "kling-v4-5", async () => "never", {
        circuitBreaker: breaker,
      }),
    ).rejects.toThrow(/circuit breaker is open/);

    const dir = makeTempDir("af-cd-budget-");
    const ledger = new DiffusionJobLedger(dir);
    const now = new Date().toISOString();
    ledger.upsert({
      jobId: "b1",
      shotId: "s1",
      providerId: "kling-cli",
      mode: "i2v",
      stage: "draft",
      durationSec: 5,
      promptHash: hashText("a"),
      refHashes: {},
      cacheKey: "ck-b1",
      status: "completed",
      createdAt: now,
      updatedAt: now,
    });
    expect(() =>
      assertDiffusionBudget(ledger, {
        shotId: "s1",
        stage: "draft",
        durationSec: 5,
        budget: { maxDraftJobsPerShot: 1 },
      }),
    ).toThrow(/maxDraftJobsPerShot/);
    expect(() =>
      assertDiffusionBudget(ledger, {
        shotId: "s2",
        stage: "draft",
        durationSec: 5,
        budget: { maxTotalDurationSec: 8 },
      }),
    ).toThrow(/maxTotalDurationSec/);
  });

  it("runs mock comfyui-video-mcp end-to-end inside VideoDiffusionDomainAdapter and exercises dag-diffusion-video-pipeline stages", async () => {
    const dataRoot = makeTempDir("af-cd-comfy-");
    const workDir = makeTempDir("af-cd-comfy-w-");
    const inputsDir = path.join(workDir, "inputs");
    const stagingDir = path.join(workDir, "staging");
    fs.mkdirSync(inputsDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });

    const remoteClip = path.join(workDir, "comfy-out.mp4");
    fs.writeFileSync(remoteClip, makeMinimalMp4Bytes());
    const reg = createDefaultVideoGenProviderRegistry({
      callMcpTool: async () => ({
        isError: false,
        content: [],
        text: "ok",
        structuredContent: {
          outputPath: remoteClip,
          jobId: "comfy-j1",
          seed: 9001,
          workRef: "comfy-w1",
          canUpscaleFinal: true,
        },
      }),
    });
    const adapter = new VideoDiffusionDomainAdapter({
      repoRoot,
      dataRoot,
      providerRegistry: reg,
      getPluginRegistryConfig: () =>
        PluginRegistryConfigSchema.parse({
          videoProviders: BUILT_IN_VIDEO_PROVIDER_TEMPLATES.map((p) =>
            p.id === "comfyui-video-mcp" ? { ...p, enabled: true, isDefault: true } : p,
          ),
        }),
    });

    const template = BUILT_IN_PLAN_TEMPLATES.find((t) => t.id === "dag-diffusion-video-pipeline");
    expect(template?.tasks.some((t) => t.id === "stage5a-generate-draft")).toBe(true);
    expect(template?.tasks.some((t) => t.id === "stage5c-promote-final")).toBe(true);

    const now = new Date().toISOString();
    const project = CreationProjectSchema.parse({
      id: "dag-p",
      name: "DAG Test",
      goal: "E2E",
      workspaceKinds: ["video"],
      createdAt: now,
      updatedAt: now,
    });
    const framePng = path.join(inputsDir, "key.png");
    fs.writeFileSync(framePng, Buffer.from("png"));
    const draftRes = await adapter.executeTask({
      repoRoot,
      dataRoot,
      project,
      task: PlanTaskRecordSchema.parse({
        id: "stage5a",
        planId: "p",
        projectId: project.id,
        planRevision: 1,
        title: "Draft",
        objective: "480p",
        workspaceKind: "video",
        capability: VIDEO_DIFFUSION_CAPABILITY,
        parameters: {
          prompt: "Lantern drifting",
          mode: "i2v",
          draftOnly: true,
          stage: "draft",
          resolution: "480p",
        },
        outputSpec: { kind: "video_clip" },
        status: "running",
        attemptCount: 1,
        createdAt: now,
        updatedAt: now,
      }),
      attempt: {
        attemptId: "a1",
        projectId: project.id,
        planId: "p",
        planRevision: 1,
        taskId: "stage5a",
        attemptNumber: 1,
        ownerId: "dag",
        executorId: adapter.id,
        status: "running",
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
      inputArtifacts: {
        first_frame: {
          artifactId: "ff",
          kind: "image_png",
          filename: "key.png",
          sha256: sha256File(framePng).sha256,
          stagedInputPath: framePng,
          metadata: {},
        },
      },
      signal: new AbortController().signal,
    });
    const ledgerId = String(draftRes.submission.outputs[0]?.metadata.ledgerJobId);
    const ledger = new DiffusionJobLedger(path.join(dataRoot, "projects", project.id, "diffusion"));
    ledger.attachVerifyReport(ledgerId, {
      passed: true,
      blockingIssues: [],
      warnings: [],
      checkedAt: now,
    });
    ledger.updateDraftVerdict(ledgerId, "approved", "Passed", {
      reviewId: "rev-stage5c",
    });

    const draftMp4 = path.join(stagingDir, draftRes.submission.outputs[0]!.stagedRelativePath);
    const finalRes = await adapter.executeTask({
      repoRoot,
      dataRoot,
      project,
      task: PlanTaskRecordSchema.parse({
        id: "stage5c",
        planId: "p",
        projectId: project.id,
        planRevision: 1,
        title: "Final",
        objective: "1080p",
        workspaceKind: "video",
        capability: VIDEO_DIFFUSION_CAPABILITY,
        parameters: {
          prompt: "Lantern drifting",
          mode: "i2v",
          draftOnly: false,
          stage: "final",
          resolution: "1080p",
          skipCache: true,
          outputFilename: "final-clip.mp4",
        },
        outputSpec: { kind: "video_clip" },
        status: "running",
        attemptCount: 1,
        createdAt: now,
        updatedAt: now,
      }),
      attempt: {
        attemptId: "a2",
        projectId: project.id,
        planId: "p",
        planRevision: 1,
        taskId: "stage5c",
        attemptNumber: 1,
        ownerId: "dag",
        executorId: adapter.id,
        status: "running",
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
      inputArtifacts: {
        draft_clip: {
          artifactId: "dc",
          kind: "video_clip",
          filename: "draft.mp4",
          sha256: sha256File(draftMp4).sha256,
          stagedInputPath: draftMp4,
          metadata: {
            jobId: ledgerId,
            workRef: "comfy-w1",
          },
        },
      },
      signal: new AbortController().signal,
    });
    expect(finalRes.submission.outputs[0]?.metadata.stage).toBe("final");
    expect(finalRes.submission.outputs[0]?.metadata.seed).toBe(9001);
  });

  it("verifies draft-to-final consistency (happy and mismatch) with real FFmpeg and preserves concurrent ledger writes", async () => {
    const dir = makeTempDir("af-cd-cons-");
    const draftBlue = path.join(dir, "draft-blue.mp4");
    const finalBlue = path.join(dir, "final-blue.mp4");
    const finalRed = path.join(dir, "final-red.mp4");
    makeColorMp4(draftBlue, "0x204080", 320, 180);
    makeColorMp4(finalBlue, "0x204080", 640, 360);
    makeColorMp4(finalRed, "0xb02020", 640, 360);

    const ok = await verifyDraftFinalConsistency({ draftPath: draftBlue, finalPath: finalBlue });
    expect(ok.consistent).toBe(true);
    const bad = await verifyDraftFinalConsistency({ draftPath: draftBlue, finalPath: finalRed });
    expect(bad.consistent).toBe(false);

    // Concurrent multi-process ledger writes must lose zero jobs and advance revision monotonically
    const ledgerDir = makeTempDir("af-cd-lock-");
    const workerScript = path.join(ledgerDir, "writer.ts");
    fs.writeFileSync(
      workerScript,
      `
      import { DiffusionJobLedger, hashText } from ${JSON.stringify(pathToFileURL(path.join(repoRoot, "domains/video/src/video-diffusion/jobLedger.ts")).href)};
      const [dir, prefix, countStr] = process.argv.slice(2);
      const ledger = new DiffusionJobLedger(dir);
      const count = Number(countStr);
      const now = new Date().toISOString();
      for (let i = 0; i < count; i++) {
        ledger.upsert({
          jobId: prefix + "-" + i,
          providerId: "kling-cli",
          mode: "t2v",
          stage: "draft",
          promptHash: hashText(prefix + i),
          refHashes: {},
          cacheKey: prefix + "-" + i,
          status: "completed",
          createdAt: now,
          updatedAt: now,
        });
      }
      `,
      "utf8",
    );
    const tsxCli = path.join(repoRoot, "node_modules/tsx/dist/cli.mjs");
    const spawnWriter = (prefix: string) =>
      new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, [tsxCli, workerScript, ledgerDir, prefix, "6"], {
          stdio: "ignore",
          windowsHide: true,
        });
        child.once("error", reject);
        child.once("close", (code) => resolve(code ?? 1));
      });
    const [c1, c2] = await Promise.all([spawnWriter("p1"), spawnWriter("p2")]);
    expect(c1).toBe(0);
    expect(c2).toBe(0);
    const ledgerData = new DiffusionJobLedger(ledgerDir).read();
    expect(ledgerData.jobs).toHaveLength(12);
    expect(ledgerData.revision).toBe(12);
  });

  it("checkpoints batch renders incrementally and resumes succeeded items with retryFailedOnly", async () => {
    const dataRoot = makeTempDir("af-cd-batch-");
    const batchDir = path.join(dataRoot, "batch-run");
    const ws = new VideoWorkspace(dataRoot);
    const qc = new QcVerifier(ws);
    let renderCalls = 0;
    const mockRenderer = {
      renderFinal: async (projectId: string) => {
        renderCalls++;
        if (renderCalls === 2) throw new Error("Transient Chromium crash");
        const out = path.join(batchDir, `${projectId}.mp4`);
        fs.mkdirSync(batchDir, { recursive: true });
        fs.writeFileSync(out, makeMinimalMp4Bytes());
        return {
          artifact: {
            renderId: `r-${renderCalls}`,
            kind: "final" as const,
            relativePath: "renders/final.mp4",
            sha256: sha256File(out).sha256,
            bytes: fs.statSync(out).size,
            durationMs: 10,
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

    const rows = [
      {
        itemId: "item-1",
        brandName: "A",
        badge: "NEW",
        headline: "One",
        metricValue: "99%",
        metricLabel: "Fast",
        sellingPoints: ["Alpha"],
      },
      {
        itemId: "item-2",
        brandName: "B",
        badge: "NEW",
        headline: "Two",
        metricValue: "95%",
        metricLabel: "Safe",
        sellingPoints: ["Beta"],
      },
    ];
    const first = await runBatchRender(ws, mockRenderer, qc, {
      templateId: "tpl-marketing-batch",
      rows,
      concurrency: 1,
      runQc: false,
      outputDir: batchDir,
    });
    expect(first.succeeded).toBe(1);
    expect(first.failed).toBe(1);
    expect(fs.existsSync(first.summaryJsonPath)).toBe(true);

    const resumed = await runBatchRender(ws, mockRenderer, qc, {
      templateId: "tpl-marketing-batch",
      rows,
      concurrency: 1,
      runQc: false,
      resumeFromBatchDir: batchDir,
      retryFailedOnly: true,
    });
    expect(resumed.succeeded).toBe(2);
    expect(resumed.failed).toBe(0);
    expect(resumed.resumedCount).toBe(1);
    expect(resumed.items[0]?.resumed).toBe(true);
    expect(renderCalls).toBe(3); // Only row 2 re-rendered
  });
});
