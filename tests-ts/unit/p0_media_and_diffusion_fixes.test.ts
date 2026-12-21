import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compileStaticVisualBlueprint } from "../../domains/media/src/image/staticVisual.js";
import {
  PluginRegistryConfigSchema,
  VideoProviderPluginSchema,
} from "../../domains/media/src/shared/contracts/index.js";
import { sha256String } from "../../domains/media/src/shared/hash.js";
import { VideoWorkspace } from "../../domains/media/src/shared/workspace.js";
import { prepareIsolatedWorkerBundle } from "../../domains/media/src/video-code/orchestration/injector.js";
import { QcVerifier } from "../../domains/media/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/media/src/video-code/renderer.js";
import { VideoDomainAdapter } from "../../domains/media/src/video-code/videoAdapter.js";
import { VideoDomainWorkspaceHandler } from "../../domains/media/src/video-code/videoWorkspace.js";
import { BUILT_IN_VIDEO_PROVIDER_TEMPLATES } from "../../domains/media/src/video-diffusion/videoGenProviders.js";
import {
  buildKlingCliArgs,
  createDefaultVideoGenProviderRegistry,
} from "../../domains/media/src/video-diffusion/videoGenRegistry.js";
import { type AdapterTaskContext, PlanTaskRecordSchema } from "../../platform/contracts/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "vc-p0-m2a-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTaskContext(options: {
  dataRoot: string;
  capability: string;
  parameters?: Record<string, unknown>;
  inputArtifacts?: AdapterTaskContext["inputArtifacts"];
  projectId?: string;
  workspaceId?: string;
  providerId?: string;
}): AdapterTaskContext {
  const projectId = options.projectId ?? "proj-p0";
  const workspaceId = options.workspaceId ?? projectId;
  const workDir = makeTempDir("vc-work-");
  const inputsDir = makeTempDir("vc-inputs-");
  const stagingDir = makeTempDir("vc-staging-");
  const inputArtifacts: AdapterTaskContext["inputArtifacts"] = {};
  for (const [alias, entry] of Object.entries(options.inputArtifacts ?? {})) {
    const dest = path.join(inputsDir, path.basename(entry.stagedInputPath));
    fs.copyFileSync(entry.stagedInputPath, dest);
    inputArtifacts[alias] = {
      ...entry,
      stagedInputPath: dest,
    };
  }
  return {
    repoRoot,
    dataRoot: options.dataRoot,
    project: {
      schemaVersion: 1,
      id: projectId,
      name: "P0 Test Project",
      goal: "Verify P0 media and diffusion fixes",
      workspaceKinds: ["video"],
      workspaceRefs: [
        {
          kind: "video",
          workspaceId,
          rootRelativePath: `projects/${workspaceId}`,
          revision: 1,
          metadata: {},
        },
      ],
      deliverables: [],
      planRefs: [],
      revision: 1,
      status: "active",
      metadata: {},
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    task: PlanTaskRecordSchema.parse({
      id: "task-1",
      planId: "plan-1",
      projectId,
      planRevision: 1,
      title: `Execute ${options.capability}`,
      objective: `Run ${options.capability}`,
      capability: options.capability,
      workspaceKind: "video",
      workspaceId,
      parameters: options.parameters ?? {},
      executorPolicy: options.providerId ? { providerId: options.providerId } : {},
      outputSpec: { kind: "video_clip", minCount: 1 },
      status: "running",
      attemptCount: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
    attempt: {
      attemptId: "attempt-1",
      projectId,
      planId: "plan-1",
      planRevision: 1,
      taskId: "task-1",
      attemptNumber: 1,
      ownerId: "test-owner",
      executorId: "video",
      status: "running",
      summary: "",
      inputHashes: {},
      outputArtifactIds: [],
      checkIds: [],
      stagingDir,
      selectionReasons: [],
      startedAt: "2026-01-01T00:00:00.000Z",
    },
    workDir,
    inputsDir,
    stagingDir,
    inputArtifacts,
    signal: new AbortController().signal,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("P0 Fix — HTTP cloud video polling, local reference forwarding & download", () => {
  it("submits with local referencePaths encoded as data URIs, polls queued->running->succeeded, and downloads MP4 to outputPath", async () => {
    const dir = makeTempDir();
    const keyframePath = path.join(dir, "start-frame.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    fs.writeFileSync(keyframePath, pngBytes);
    const outputPath = path.join(dir, "nested", "result.mp4");
    const mp4Bytes = Buffer.from("00000018ftypmp42-mock-video-bytes");

    const provider = VideoProviderPluginSchema.parse({
      id: "cloud-video-generic",
      name: "Mock Cloud Video",
      kind: "http_video_api",
      enabled: true,
      baseUrlEnv: "MOCK_VIDEO_BASE_URL",
      apiKeyEnv: "MOCK_VIDEO_API_KEY",
      modes: ["i2v", "first_last"],
      durationRangeSec: [2, 10],
      timeoutSec: 30,
    });
    const env = {
      MOCK_VIDEO_BASE_URL: "https://video-api.example.invalid",
      MOCK_VIDEO_API_KEY: "secret-cloud-key",
    };

    const requests: Array<{ url: string; method?: string; headers?: HeadersInit; body?: string }> =
      [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({
        url,
        method: init?.method,
        headers: init?.headers,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (requests.length === 1) {
        return new Response(JSON.stringify({ data: { job_id: "job-77", status: "queued" } }), {
          status: 200,
        });
      }
      if (requests.length === 2) {
        return new Response(JSON.stringify({ data: { job_id: "job-77", status: "running" } }), {
          status: 200,
        });
      }
      if (requests.length === 3) {
        return new Response(
          JSON.stringify({
            data: {
              job_id: "job-77",
              status: "succeeded",
              video_url: "https://cdn.other-origin.invalid/clips/job-77.mp4",
            },
          }),
          { status: 200 },
        );
      }
      return new Response(mp4Bytes, { status: 200, headers: { "Content-Type": "video/mp4" } });
    });

    const registry = createDefaultVideoGenProviderRegistry();
    const result = await registry.resolveForProvider(provider).generate(
      provider,
      {
        prompt: "Lantern swaying in harbor mist",
        mode: "i2v",
        durationSec: 4,
        referencePaths: [{ role: "first_frame", path: keyframePath }],
        outputPath,
        pollIntervalMs: 10,
        fetchImpl: mockFetch as unknown as typeof fetch,
      },
      env,
    );

    expect(result.status).toBe("succeeded");
    expect(result.jobId).toBe("job-77");
    expect(result.outputPath).toBe(outputPath);
    expect(result.videoUrl).toBe("https://cdn.other-origin.invalid/clips/job-77.mp4");
    expect(fs.existsSync(outputPath)).toBe(true);
    expect(fs.readFileSync(outputPath)).toEqual(mp4Bytes);
    expect(requests).toHaveLength(4);

    // Local referencePaths MUST be forwarded in the submission body as a data URI
    const submitBody = JSON.parse(requests[0]!.body ?? "{}") as {
      referenceUrls?: Array<{ role: string; url: string }>;
    };
    expect(submitBody.referenceUrls).toEqual([
      {
        role: "first_frame",
        url: `data:image/png;base64,${pngBytes.toString("base64")}`,
      },
    ]);
    // Cross-origin CDN download must not receive the provider API bearer token
    expect(requests[3]!.headers).toBeUndefined();
  });

  it("bridges mcp-video-default via callCompanionMcpTool and stages the returned clip", async () => {
    const dir = makeTempDir();
    const remoteOut = path.join(dir, "comfy-generated.mp4");
    const outputPath = path.join(dir, "staged-output.mp4");
    const clipData = Buffer.from("comfyui-video-bytes");
    fs.writeFileSync(remoteOut, clipData);

    const comfy = {
      ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "comfyui-video-mcp")!,
      enabled: true,
    };
    const mockCallMcpTool = vi.fn(async (_endpoint, toolName, args) => {
      expect(toolName).toBe("run_workflow");
      expect(args).toMatchObject({ prompt: "Ocean waves at dusk", wait: true });
      return {
        isError: false,
        content: [{ type: "text", text: JSON.stringify({ outputPath: remoteOut }) }],
        structuredContent: { outputPath: remoteOut },
        text: JSON.stringify({ outputPath: remoteOut }),
      };
    });

    const registry = createDefaultVideoGenProviderRegistry({ callMcpTool: mockCallMcpTool });
    const result = await registry.resolveForProvider(comfy).generate(comfy, {
      prompt: "Ocean waves at dusk",
      mode: "i2v",
      outputPath,
    });

    expect(mockCallMcpTool).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("succeeded");
    expect(result.outputPath).toBe(outputPath);
    expect(fs.readFileSync(outputPath)).toEqual(clipData);
  });
});

describe("P0 Fix — kling-cli argument builder", () => {
  it("passes --model, --image for first_frame, --tailImage for last_frame, --negative_prompt and --seed", () => {
    const args = buildKlingCliArgs(
      {
        prompt: "Camera tracks across wet basalt pier",
        negativePrompt: "blurry, jitter",
        mode: "first_last",
        model: "kling-video-v4_5_preview",
        durationSec: 5,
        aspectRatio: "16:9",
        seed: 42,
        generateAudio: true,
        referencePaths: [
          { role: "first_frame", path: "/tmp/start.png" },
          { role: "last_frame", path: "/tmp/end.png" },
        ],
        outputPath: "/tmp/out.mp4",
      },
      { id: "kling-cli" },
    );

    expect(args[0]).toBe("image_to_video");
    expect(args).toContain("--model");
    expect(args[args.indexOf("--model") + 1]).toBe("kling-video-v4_5_preview");
    expect(args).toContain("--image");
    expect(args[args.indexOf("--image") + 1]).toBe("/tmp/start.png");
    expect(args).toContain("--tailImage");
    expect(args[args.indexOf("--tailImage") + 1]).toBe("/tmp/end.png");
    expect(args).not.toContain("--first_frame");
    expect(args).not.toContain("--last_frame");
    expect(args[args.indexOf("--negative_prompt") + 1]).toBe("blurry, jitter");
    expect(args[args.indexOf("--seed") + 1]).toBe("42");
  });

  it("includes --model on draft_to_final_video, falls back to provider.defaultModel, and throws if missing", () => {
    const draftArgs = buildKlingCliArgs(
      {
        prompt: "",
        mode: "i2v",
        sourceWorkRef: "work-ref-99",
        outputPath: "/tmp/final.mp4",
      },
      { id: "kling-cli", defaultModel: "kling-video-v4_5_preview" },
    );
    expect(draftArgs).toEqual([
      "draft_to_final_video",
      "--model",
      "kling-video-v4_5_preview",
      "--source_work",
      "work-ref-99",
      "--output",
      "/tmp/final.mp4",
      "--poll",
    ]);

    expect(() =>
      buildKlingCliArgs(
        {
          prompt: "Missing model",
          mode: "t2v",
          outputPath: "/tmp/out.mp4",
        },
        { id: "kling-cli" },
      ),
    ).toThrow(/--model[\s\S]*who_am_i/i);
  });

  it("rejects multi-tile reference-sheet inputs cleanly", () => {
    expect(() =>
      buildKlingCliArgs({
        prompt: "Do not feed contact sheet",
        mode: "i2v",
        model: "kling-video-v4_0",
        referencePaths: [{ role: "reference-sheet", path: "/tmp/contact-sheet.png" }],
        outputPath: "/tmp/out.mp4",
      }),
    ).toThrow(/reference-sheet/i);
  });
});

describe("P0 Fix — injector.ts worker tsconfig & MCP entry paths", () => {
  it("generates tsconfig.worker.json and mcp-config.json pointing to existing domains/media/src/video-code files", () => {
    const dataRoot = makeTempDir();
    const bundle = prepareIsolatedWorkerBundle({
      repoRoot,
      dataRoot,
      runId: "run-injector-paths",
      role: "shot_coder",
      projectId: "proj-paths",
      shotId: "shot-1",
      skills: [],
      includeVideoCreatorMcp: true,
      taskBrief: "Verify paths",
    });

    const tsconfig = JSON.parse(fs.readFileSync(bundle.tsconfigPath!, "utf8")) as {
      compilerOptions: { paths: Record<string, string[]> };
    };
    const primitivesPath = tsconfig.compilerOptions.paths["videocreator/primitives"]?.[0];
    expect(primitivesPath).toBeDefined();
    expect(primitivesPath).toContain("domains/media/src/video-code/remotion/primitives/index.tsx");
    expect(fs.existsSync(primitivesPath!)).toBe(true);

    const mcpConfig = JSON.parse(fs.readFileSync(bundle.mcpConfigPath, "utf8")) as {
      mcpServers: { videocreator: { args: string[] } };
    };
    const mcpEntryPath = mcpConfig.mcpServers.videocreator.args[1];
    expect(mcpEntryPath).toBeDefined();
    expect(mcpEntryPath!.replaceAll("\\", "/")).toContain("domains/media/src/mcp/cli.ts");
    expect(fs.existsSync(mcpEntryPath!)).toBe(true);
  });
});

describe("P0 Fix — VideoDomainAdapter shadow workspace, video.bind_clip, generate_reference & tts", () => {
  it("copies outputs inside withShadowWorkspace for image.render_template, video.render_manim, and image.generate_reference without ENOENT", async () => {
    const dataRoot = makeTempDir();
    const videoWorkspace = new VideoWorkspace(dataRoot);
    videoWorkspace.createProject({
      id: "proj-shadow",
      name: "Shadow Fix Project",
      templateId: "tpl-product-promo",
    });

    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7]);
    const fakeMp4 = Buffer.from("fake-manim-mp4-data");

    const adapter = new VideoDomainAdapter({
      repoRoot,
      dataRoot,
      videoWorkspace,
      renderer: new VideoRenderer(videoWorkspace, { repoRoot }),
      qcVerifier: new QcVerifier(videoWorkspace),
      getPluginRegistryConfig: () => PluginRegistryConfigSchema.parse({}),
      renderImageTemplateFn: async (shadowWorkspace, _root, projectId, opts) => {
        const written = shadowWorkspace.writeAssetBuffer(projectId, fakePng, {
          id: opts.assetId ?? "tpl-img-1",
          kind: "image",
          filename: "tpl-img-1.png",
          width: 1200,
          height: 1600,
        });
        return {
          ...written,
          absolutePath: shadowWorkspace.resolveAssetAbsolutePath(projectId, written.asset.id),
          url: "about:blank",
          width: 1200,
          height: 1600,
        };
      },
      renderManimSceneFn: async (shadowWorkspace, _root, projectId, opts) => {
        const written = shadowWorkspace.writeAssetBuffer(projectId, fakeMp4, {
          id: opts.assetId ?? "manim-clip-1",
          kind: "video",
          filename: "manim-clip-1.mp4",
          durationSec: 3.5,
          width: 1280,
          height: 720,
        });
        return {
          ...written,
          absolutePath: shadowWorkspace.resolveAssetAbsolutePath(projectId, written.asset.id),
        };
      },
      generateReferenceFn: async (shadowWorkspace, _registry, projectId) => {
        const { projectDir } = shadowWorkspace.getProjectPaths(projectId);
        const relPath = "references/_project/ref-test/source.png";
        const absPath = path.join(projectDir, relPath);
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fs.writeFileSync(absPath, fakePng);
        return {
          id: "ref-test",
          scope: "project",
          role: "style_anchor",
          mediaKind: "image",
          providerId: "mock-image",
          relativePath: relPath,
          previewImageRelativePath: relPath,
          keyframeRelativePaths: [],
          visualTokens: {
            width: 1280,
            height: 720,
            aspectRatio: "16:9",
            dominantColors: ["#112233"],
            suggestedBackgroundHex: "#112233",
            suggestedAccentHex: "#EEAA22",
            meanLuma: 40,
            polarity: "dark",
            contrastScore: 50,
            compositionGrid3x3: [10, 10, 10, 10, 100, 10, 10, 10, 10],
            focalRegion: "center",
          },
          sha256: sha256String(fakePng),
          bytes: fakePng.byteLength,
          createdAt: "2026-01-01T00:00:00.000Z",
        };
      },
    });

    const imgCtx = makeTaskContext({
      dataRoot,
      projectId: "proj-shadow",
      capability: "image.render_template",
      parameters: { presetId: "launch-orbit" },
    });
    const imgRes = await adapter.executeTask(imgCtx);
    const imgStaged = path.join(
      imgCtx.stagingDir,
      imgRes.submission.outputs[0]!.stagedRelativePath,
    );
    expect(fs.readFileSync(imgStaged)).toEqual(fakePng);
    expect(fs.existsSync(path.join(imgCtx.workDir, ".render-shadow"))).toBe(false);

    const manimCtx = makeTaskContext({
      dataRoot,
      projectId: "proj-shadow",
      capability: "video.render_manim",
      parameters: { presetId: "unit-circle", quality: "preview" },
    });
    const manimRes = await adapter.executeTask(manimCtx);
    const manimStaged = path.join(
      manimCtx.stagingDir,
      manimRes.submission.outputs[0]!.stagedRelativePath,
    );
    expect(fs.readFileSync(manimStaged)).toEqual(fakeMp4);
    expect(fs.existsSync(path.join(manimCtx.workDir, ".render-shadow"))).toBe(false);

    const refCtx = makeTaskContext({
      dataRoot,
      projectId: "proj-shadow",
      capability: "image.generate_reference",
      parameters: { prompt: "Minimalist studio lighting" },
    });
    const refRes = await adapter.executeTask(refCtx);
    const refStaged = path.join(
      refCtx.stagingDir,
      refRes.submission.outputs[0]!.stagedRelativePath,
    );
    expect(fs.readFileSync(refStaged)).toEqual(fakePng);
    expect(fs.existsSync(path.join(refCtx.workDir, ".render-shadow"))).toBe(false);
  });

  it("declares and executes video.bind_clip and audio.tts_synthesize, applying the bind_clip patch cleanly", async () => {
    const dataRoot = makeTempDir();
    const videoWorkspace = new VideoWorkspace(dataRoot);
    videoWorkspace.createProject({
      id: "proj-bind",
      name: "Bind Clip Project",
      templateId: "tpl-product-promo",
    });

    const adapter = new VideoDomainAdapter({
      repoRoot,
      dataRoot,
      videoWorkspace,
      renderer: new VideoRenderer(videoWorkspace, { repoRoot }),
      qcVerifier: new QcVerifier(videoWorkspace),
      getPluginRegistryConfig: () => PluginRegistryConfigSchema.parse({}),
    });

    const bindCapability = adapter.capabilities().find((c) => c.capability === "video.bind_clip");
    expect(bindCapability).toBeDefined();
    expect(bindCapability?.mutatesWorkspace).toBe(true);
    expect(bindCapability?.outputKinds).toEqual(["video_clip", "scene_manifest"]);

    const srcDir = makeTempDir();
    const clipFile = path.join(srcDir, "diffusion-shot.mp4");
    const clipBytes = Buffer.from("mock-bound-diffusion-mp4-content");
    fs.writeFileSync(clipFile, clipBytes);
    const clipSha = sha256String(clipBytes);

    const bindCtx = makeTaskContext({
      dataRoot,
      projectId: "proj-bind",
      capability: "video.bind_clip",
      parameters: {
        shotId: "diffusion-scene-1",
        title: "Diffusion Scene 1",
        durationInFrames: 90,
      },
      inputArtifacts: {
        clip: {
          artifactId: "art-clip-1",
          kind: "video_clip",
          filename: "diffusion-shot.mp4",
          sha256: clipSha,
          stagedInputPath: clipFile,
          metadata: {},
        },
      },
    });

    const claims = adapter.resolveRequiredWriteClaims(bindCtx.project, bindCtx.task);
    expect(claims).toContain("video:shot:diffusion-scene-1");

    const bindResult = await adapter.executeTask(bindCtx);
    expect(bindResult.submission.outputs.map((o) => o.kind)).toEqual([
      "video_clip",
      "scene_manifest",
    ]);
    expect(bindResult.submission.patches).toHaveLength(1);

    const patch = bindResult.submission.patches[0]!;
    const handler = new VideoDomainWorkspaceHandler(videoWorkspace, repoRoot);
    const applied = await handler.applyPatch(bindCtx.project, patch);
    expect(applied.ok).toBe(true);

    const updatedProject = videoWorkspace.loadProject("proj-bind");
    const boundShot = updatedProject.storyboard.shots.find((s) => s.id === "diffusion-scene-1");
    expect(boundShot?.kind).toBe("template");
    if (boundShot?.kind === "template") {
      expect(boundShot.componentId).toBe("video_clip");
      const assetId = String(boundShot.props.videoAssetId);
      const asset = updatedProject.assets.find((a) => a.id === assetId);
      expect(asset?.kind).toBe("video");
      expect(asset?.sha256).toBe(clipSha);
    }

    const ttsCtx = makeTaskContext({
      dataRoot,
      projectId: "proj-bind",
      capability: "audio.tts_synthesize",
      parameters: {
        text: "Welcome to deterministic creative orchestration.",
        providerId: "deterministic",
      },
    });
    const ttsRes = await adapter.executeTask(ttsCtx);
    expect(ttsRes.submission.outputs.map((o) => o.kind)).toEqual(["audio_wav", "captions"]);
    const wavPath = path.join(ttsCtx.stagingDir, ttsRes.submission.outputs[0]!.stagedRelativePath);
    const capPath = path.join(ttsCtx.stagingDir, ttsRes.submission.outputs[1]!.stagedRelativePath);
    expect(fs.readFileSync(wavPath).subarray(0, 4).toString("ascii")).toBe("RIFF");
    const captionsJson = JSON.parse(fs.readFileSync(capPath, "utf8")) as { captions: unknown[] };
    expect(captionsJson.captions.length).toBeGreaterThan(0);
  });
});

describe("P0 Fix — staticVisual.ts lazy opt-in example pack loading", () => {
  it("does NOT read examples/style-packs/static-visual/* for neutral briefs (with or without seriesQuota)", () => {
    const readSpy = vi.spyOn(fs, "readFileSync");
    const existsSpy = vi.spyOn(fs, "existsSync");

    const neutral = compileStaticVisualBlueprint(
      {
        track: "static_visual",
        subjectTruth: "Minimalist stoneware teapot on warm oak table",
        textPolicy: "no_text_in_image",
        targetModelMode: "image_t2i",
        seriesQuota: {
          count: 6,
          closeups: 2,
          mediums: 2,
          wides: 2,
          maxSimilarPoses: 2,
        },
      },
      { repoRoot },
    );

    const touchedExampleFiles = [
      ...readSpy.mock.calls.map((c) => String(c[0])),
      ...existsSpy.mock.calls.map((c) => String(c[0])),
    ].filter((p) => p.replaceAll("\\", "/").includes("examples/style-packs/static-visual"));

    expect(touchedExampleFiles).toEqual([]);
    expect(neutral.metadata.neutralBaseline).toBe(true);
    expect(neutral.metadata.loadedPacks).toEqual([]);
    expect(neutral.metadata.seriesPresetId).toBeNull();
    expect(neutral.prompt).toContain("Minimalist stoneware teapot");
    expect(neutral.prompt).toContain("Series plan: 6 images");

    // Explicitly opting in via includeExamplePacks: true loads series-quotas.json on demand
    const optedIn = compileStaticVisualBlueprint(
      {
        track: "static_visual",
        subjectTruth: "Minimalist stoneware teapot on warm oak table",
        textPolicy: "no_text_in_image",
        targetModelMode: "image_t2i",
        seriesQuota: {
          count: 9,
          closeups: 2,
          mediums: 4,
          wides: 3,
          subjectHeightPctRange: [50, 75],
          maxSimilarPoses: 2,
          canaryPages: [1, 4, 7, 9],
        },
      },
      { repoRoot, includeExamplePacks: true },
    );
    expect(optedIn.metadata.neutralBaseline).toBe(false);
    expect(optedIn.metadata.loadedPacks).toContain("series-quotas");
  });
});
