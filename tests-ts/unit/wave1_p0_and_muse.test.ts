import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreatePluginRegistry } from "../../domains/video/src/shared/pluginRegistry.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";
import { QcVerifier } from "../../domains/video/src/video-code/qc.js";
import { VideoRenderer } from "../../domains/video/src/video-code/renderer.js";
import { VideoDomainAdapter } from "../../domains/video/src/video-code/videoAdapter.js";
import { normalizeCompiledReferenceBindings } from "../../domains/video/src/video-diffusion/diffusionService.js";
import {
  createHttpApiVideoProviderModule,
  normalizeHttpApiBaseUrl,
  resolveHttpApiEndpointUrl,
} from "../../domains/video/src/video-diffusion/httpVideoProvider.js";
import { BUILT_IN_VIDEO_PROVIDER_TEMPLATES } from "../../domains/video/src/video-diffusion/videoGenProviders.js";
import {
  buildKlingCliArgs,
  expandMcpVideoArgs,
} from "../../domains/video/src/video-diffusion/videoGenRegistry.js";
import type { VideoProviderPlugin } from "../../platform/contracts/pluginRegistry.js";
import { BUILT_IN_PLAN_TEMPLATES } from "../../platform/orchestration/planTemplates.js";
import { BUILT_IN_WORKFLOW_NODES } from "../../platform/orchestration/workflowNodeRegistry.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-wave1-"));
  tempDirs.push(dir);
  return dir;
}

// Minimal valid MP4 header containing 'ftypisom' box (>16 bytes).
function makeFakeMp4(): Buffer {
  const buf = Buffer.alloc(32, 0);
  buf.writeUInt32BE(24, 0);
  buf.write("ftypisom", 4, "ascii");
  buf.writeUInt32BE(512, 12);
  buf.write("isomiso2", 16, "ascii");
  return buf;
}

afterEach(async () => {
  for (const srv of servers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 1 — Muse http_api video provider & P0 hardening", () => {
  it("normalizes /v1 base URLs without duplicating /v1/v1 segments", () => {
    expect(normalizeHttpApiBaseUrl("https://muse.wkscc.cc.cd/v1/")).toBe(
      "https://muse.wkscc.cc.cd/v1",
    );
    expect(resolveHttpApiEndpointUrl("https://muse.wkscc.cc.cd/v1", "/videos")).toBe(
      "https://muse.wkscc.cc.cd/v1/videos",
    );
    expect(resolveHttpApiEndpointUrl("https://muse.wkscc.cc.cd/v1", "/v1/videos")).toBe(
      "https://muse.wkscc.cc.cd/v1/videos",
    );
    expect(resolveHttpApiEndpointUrl("https://muse.wkscc.cc.cd", "/v1/videos")).toBe(
      "https://muse.wkscc.cc.cd/v1/videos",
    );
    expect(() => normalizeHttpApiBaseUrl("file:///etc/passwd")).toThrow(/http\(s\)/i);
  });

  it("registers muse-image enabled as default and muse-video2 disabled by default in the v5 registry", () => {
    const cleanRoot = makeTempDir();
    const registryPath = path.join(cleanRoot, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    fs.copyFileSync(
      path.resolve(process.cwd(), "resources/registry/agentforge.resources.json"),
      registryPath,
    );
    const snapshot = loadOrCreatePluginRegistry(cleanRoot, undefined, {
      skipProbes: true,
    });
    const museImage = snapshot.config.imageProviders.find((p) => p.id === "muse-image");
    const museVideo = snapshot.config.videoProviders.find((p) => p.id === "muse-video2");
    expect(museImage?.enabled).toBe(true);
    expect(museImage?.isDefault).toBe(true);
    expect(museImage?.kind).toBe("openai_compatible_image");
    expect(museImage?.baseUrlEnv).toBe("MUSE_BASE_URL");
    expect(museVideo?.enabled).toBe(false);
    expect(museVideo?.kind).toBe("http_api");
    expect(museVideo?.baseUrlEnv).toBe("MUSE_BASE_URL");
    expect(museVideo?.endpointPath).toBe("/videos");

    const comfy = snapshot.config.videoProviders.find((p) => p.id === "comfyui-video-mcp");
    expect(comfy?.mcpArgsTemplate?.reference_video_path).toBe("{{referenceVideoPath}}");
    expect(comfy?.mcpArgsTemplate?.audio_ref_path).toBe("{{audioRefPath}}");
  });

  it("probes disabled / unconfigured / ready without leaking secrets", () => {
    const template = BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "muse-video2")!;
    const mod = createHttpApiVideoProviderModule({ pollIntervalMs: 20 });

    expect(mod.probe(template, {}).status).toBe("disabled");

    const enabled: VideoProviderPlugin = { ...template, enabled: true };
    expect(mod.probe(enabled, {}).status).toBe("optional_unconfigured");

    const secret = "sk-super-secret-muse-token-999";
    const ready = mod.probe(enabled, {
      MUSE_BASE_URL: "https://muse.wkscc.cc.cd/v1",
      MUSE_API_KEY: secret,
    });
    expect(ready.available).toBe(true);
    expect(ready.status).toBe("ready");
    expect(ready.detail).not.toContain(secret);
  });

  it("submits async video job, polls status, downloads MP4 via /content, and verifies ftyp header", async () => {
    let submitCount = 0;
    let pollCount = 0;
    let receivedAuth = "";
    let receivedBody: Record<string, unknown> = {};
    const fakeMp4 = makeFakeMp4();

    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/videos") {
        submitCount += 1;
        receivedAuth = String(req.headers.authorization ?? "");
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          receivedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: "job_muse_1", status: "queued" }));
        });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/videos/job_muse_1") {
        pollCount += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "job_muse_1",
            status: pollCount >= 2 ? "completed" : "in_progress",
          }),
        );
        return;
      }
      if (req.method === "GET" && req.url === "/v1/videos/job_muse_1/content") {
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

    const dir = makeTempDir();
    const outPath = path.join(dir, "muse-out.mp4");
    const firstFrame = path.join(dir, "frame.png");
    fs.writeFileSync(firstFrame, Buffer.from("89504e470d0a1a0a", "hex"));

    const provider: VideoProviderPlugin = {
      ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "muse-video2")!,
      enabled: true,
    };
    const mod = createHttpApiVideoProviderModule({ pollIntervalMs: 20 });
    const result = await mod.generate(
      provider,
      {
        prompt: "A glass prism spinning on dark slate",
        mode: "i2v",
        durationSec: 5,
        resolution: "480p",
        draftOnly: true,
        referencePaths: [{ role: "first_frame", path: firstFrame }],
        outputPath: outPath,
      },
      {
        MUSE_BASE_URL: `http://127.0.0.1:${port}/v1`,
        MUSE_API_KEY: "test-key-abc",
      },
    );

    expect(submitCount).toBe(1);
    expect(pollCount).toBeGreaterThanOrEqual(2);
    expect(receivedAuth).toBe("Bearer test-key-abc");
    expect(receivedBody.model).toBe("muse-video2");
    expect(receivedBody.seconds).toBe(5);
    expect(String(receivedBody.input_reference)).toMatch(/^data:image\/png;base64,/);
    expect(result.status).toBe("succeeded");
    expect(result.jobId).toBe("job_muse_1");
    expect(fs.readFileSync(outPath).equals(fakeMp4)).toBe(true);
  });

  it("rejects non-MP4 responses and does not retry POST on HTTP 500 or 429", async () => {
    let calls = 0;
    const server = http.createServer((req, res) => {
      calls += 1;
      if (req.url === "/v1/videos" && calls === 1) {
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "12" });
        res.end(JSON.stringify({ error: { message: "Too many requests" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "video/mp4" });
      res.end(Buffer.from("<html>not a real mp4 file at all</html>"));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const provider: VideoProviderPlugin = {
      ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "muse-video2")!,
      enabled: true,
    };
    const mod = createHttpApiVideoProviderModule({ pollIntervalMs: 20 });
    const env = { MUSE_BASE_URL: `http://127.0.0.1:${port}/v1`, MUSE_API_KEY: "test-key" };
    const outPath = path.join(makeTempDir(), "bad.mp4");

    await expect(
      mod.generate(provider, { prompt: "x", mode: "t2v", outputPath: outPath }, env),
    ).rejects.toThrow(/RATE_LIMITED/);
    expect(calls).toBe(1);

    await expect(
      mod.generate(provider, { prompt: "x", mode: "t2v", outputPath: outPath }, env),
    ).rejects.toThrow(/invalid video payload/i);
    expect(calls).toBe(2);
    expect(fs.existsSync(outPath)).toBe(false);
  });

  it("expands comfyui-video-mcp referenceVideoPath/audioRefPath without misrouting them to firstFramePath", () => {
    const comfy = BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "comfyui-video-mcp")!;
    const expanded = expandMcpVideoArgs(comfy, {
      prompt: "Match pacing",
      mode: "i2v",
      outputPath: "out.mp4",
      referencePaths: [
        { role: "pacing_video", path: "/tmp/ref.mp4" },
        { role: "audio_ref", path: "/tmp/ref.wav" },
      ],
    });
    expect(expanded.first_frame_path).toBeUndefined();
    expect(expanded.reference_video_path).toBe("/tmp/ref.mp4");
    expect(expanded.audio_ref_path).toBe("/tmp/ref.wav");
  });

  it("uses consistent --enableAudio flag in buildKlingVideoArgs for generateAudio", () => {
    const kling = BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "kling-cli")!;
    const args = buildKlingCliArgs(
      {
        prompt: "Rain over harbor",
        mode: "t2v",
        model: "kling-v2",
        generateAudio: true,
        outputPath: "out.mp4",
      },
      kling,
    );
    expect(args).toContain("--enableAudio");
    expect(args).not.toContain("--enable_audio");
  });

  it("exposes video.analyze_reference and video.compare_sequence on VideoDomainAdapter and keeps DAG bindings valid", () => {
    const dataRoot = makeTempDir();
    const videoWorkspace = new VideoWorkspace(dataRoot);
    const renderer = new VideoRenderer(videoWorkspace);
    const qcVerifier = new QcVerifier(videoWorkspace);
    const adapter = new VideoDomainAdapter({
      repoRoot: process.cwd(),
      dataRoot,
      videoWorkspace,
      renderer,
      qcVerifier,
    });
    const caps = new Set(adapter.capabilities().map((c) => c.capability));
    expect(caps.has("video.analyze_reference")).toBe(true);
    expect(caps.has("video.compare_sequence")).toBe(true);

    const nodeById = new Map(BUILT_IN_WORKFLOW_NODES.map((n) => [n.id, n]));
    const repl = BUILT_IN_PLAN_TEMPLATES.find(
      (t) => t.id === "dag-reference-video-replication-hybrid",
    );
    const stage3b = repl?.tasks.find((t) => t.id === "stage3b-generate-diffusion-segments");
    expect(stage3b?.nodeTypeId).toBe("node.video.generate_diffusion");
    expect(nodeById.get("node.video.generate_diffusion")?.kind).toBe("task");
  });

  it("normalizes referenceBindings from both array (compile_storyboard) and record (replicationDraft) formats", () => {
    expect(
      normalizeCompiledReferenceBindings({
        first_frame: "assets/first.png",
        pacing_video: "assets/pace.mp4",
      }),
    ).toEqual({
      first_frame: "assets/first.png",
      pacing_video: "assets/pace.mp4",
    });

    expect(
      normalizeCompiledReferenceBindings([
        { role: "first_frame", sourcePath: "assets/a.png", included: true },
        { role: "last_frame", sourcePath: "assets/dropped.png", included: false },
        { role: "pacing_video", path: "assets/p.mp4" },
        { role: "first_frame", sourcePath: "assets/duplicate.png", included: true },
      ]),
    ).toEqual({
      first_frame: "assets/a.png",
      pacing_video: "assets/p.mp4",
    });
  });
});
