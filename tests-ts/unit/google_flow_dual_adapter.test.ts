import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { GAME_DOMAIN_RESOURCES } from "../../domains/game/src/resourceSubscription.js";
import { IMAGE_DOMAIN_RESOURCES } from "../../domains/image/src/resourceSubscription.js";
import { MODELING_DOMAIN_RESOURCES } from "../../domains/modeling/src/resourceSubscription.js";
import { VIDEO_DOMAIN_RESOURCES } from "../../domains/video/src/resourceSubscription.js";
import { defaultVideoGenProviderRegistry } from "../../domains/video/src/video-diffusion/videoGenRegistry.js";
import {
  loadRootPluginRegistry,
  PluginRegistryError,
  validatePluginRegistryConfig,
} from "../../platform/config/registryKernel.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";
import {
  detectFlowMediaExtension,
  extractGeminiMediaOutputs,
  GOOGLE_FLOW_DRIVER_ID,
} from "../../platform/drivers/googleFlowDriver.js";
import { defaultToolDriverRegistry } from "../../platform/plugins/toolDriver.js";
import {
  defaultResourcePluginRegistry,
  loadUnifiedResourceRegistry,
  pluginRegistryToUnifiedResources,
  projectLegacyResourcePools,
  RESOURCE_CATEGORY_TAGS,
  ResourcePoolEntrySchema,
  unifiedResourcesToPluginRegistryConfig,
} from "../../platform/resources/index.js";
import { defaultImageProviderRegistry } from "../../resources/src/imageProviders/registry.js";
import { registerBuiltinResourceAdapters } from "../../resources/src/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
// Minimal valid MP4 ftyp header bytes (size=20, 'ftyp', 'isom')
const TINY_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d,
]);

const tmpDirs: string[] = [];
const servers: http.Server[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function startMockFlow2ApiServer() {
  const captured: Array<{ method?: string; url?: string; auth?: string; body?: unknown }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsedBody: unknown;
      try {
        parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
      } catch {
        parsedBody = rawBody;
      }
      captured.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: parsedBody,
      });

      if (req.url === "/health") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ backend_running: true, active_tokens: 1 }));
        return;
      }
      if (req.url === "/v1beta/models") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            models: [
              { name: "models/gemini-3.1-flash-image" },
              { name: "models/omni-1.2-flash" },
              { name: "models/veo-3.1-lite" },
            ],
          }),
        );
        return;
      }
      if (req.url === "/media/test-video.mp4") {
        res.statusCode = 200;
        res.setHeader("content-type", "video/mp4");
        res.end(TINY_MP4);
        return;
      }
      if (req.url?.startsWith("/v1beta/models/gemini-3.1-flash-image:generateContent")) {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: "image/png",
                        data: TINY_PNG.toString("base64"),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.url?.startsWith("/v1beta/models/omni-1.2-flash:generateContent")) {
        const host = req.headers.host;
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: `Generated clip: [video](http://${host}/media/test-video.mp4)`,
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1beta`,
    captured,
  };
}

afterEach(async () => {
  defaultPlatformConfigContext.reset();
  registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Google Flow (Flow2API) dual-category resource & dual-layer adapters", () => {
  it("enforces dual canonicalTags authority and routes into image and video domains without duplicates", () => {
    registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
    const spoofed = ResourcePoolEntrySchema.parse({
      id: "google-flow",
      name: "Spoofed Flow",
      adapterId: "google_flow_http_api",
      enabled: true,
      tags: ["category:game_tool", "transport:binary", "domain:image", "domain:video"],
      binding: { kind: "http_api", baseUrlEnv: "FLOW2API_BASE_URL", apiKeyEnv: "FLOW2API_API_KEY" },
    });

    const effective = defaultResourcePluginRegistry.resolveEffectiveTags(spoofed);
    expect(effective).toContain(RESOURCE_CATEGORY_TAGS.image_provider);
    expect(effective).toContain(RESOURCE_CATEGORY_TAGS.video_provider);
    expect(effective).toContain("transport:http_api");
    expect(effective).not.toContain("category:game_tool");
    expect(effective).not.toContain("transport:binary");

    const imageIds = defaultResourcePluginRegistry
      .resolveDomainResources([spoofed], IMAGE_DOMAIN_RESOURCES)
      .map((r) => r.entry.id);
    const videoIds = defaultResourcePluginRegistry
      .resolveDomainResources([spoofed], VIDEO_DOMAIN_RESOURCES)
      .map((r) => r.entry.id);
    const modelingIds = defaultResourcePluginRegistry
      .resolveDomainResources([spoofed], MODELING_DOMAIN_RESOURCES)
      .map((r) => r.entry.id);
    const gameIds = defaultResourcePluginRegistry
      .resolveDomainResources([spoofed], GAME_DOMAIN_RESOURCES)
      .map((r) => r.entry.id);

    expect(imageIds).toEqual(["google-flow"]);
    expect(videoIds).toEqual(["google-flow"]);
    expect(modelingIds).toEqual([]);
    expect(gameIds).toEqual([]);
  });

  it("keeps base template opt-in disabled, zero secrets, and round-trips dual projection losslessly", () => {
    const baseText = fs.readFileSync(
      path.join(repoRoot, "resources/registry/agentforge.resources.json"),
      "utf8",
    );
    const baseDoc = JSON.parse(baseText);
    const baseFlow = baseDoc.resources.find((r: { id: string }) => r.id === "google-flow");
    expect(baseFlow).toBeDefined();
    expect(baseFlow.enabled).toBe(false);
    expect(baseFlow.tags).toEqual(
      expect.arrayContaining([
        "category:image_provider",
        "category:video_provider",
        "domain:image",
        "domain:video",
        "transport:http_api",
        "governance:opt_in_disabled",
      ]),
    );
    expect(baseFlow.config.maxConcurrency).toBe(5);
    expect(baseFlow.binding.baseUrlEnv).toBe("FLOW2API_BASE_URL");
    expect(baseFlow.binding.apiKeyEnv).toBe("FLOW2API_API_KEY");

    const projected = projectLegacyResourcePools([baseFlow], defaultResourcePluginRegistry);
    expect(projected.imageProviders).toHaveLength(1);
    expect(projected.videoProviders).toHaveLength(1);
    expect(projected.imageProviders[0]?.id).toBe("google-flow");
    expect(projected.imageProviders[0]?.defaultModel).toBe("gemini-3.1-flash-image");
    expect(projected.imageProviders[0]?.modelEnv).toBe("FLOW2API_IMAGE_MODEL");
    expect(projected.imageProviders[0]?.maxConcurrency).toBe(5);
    expect(projected.videoProviders[0]?.id).toBe("google-flow");
    expect(projected.videoProviders[0]?.defaultModel).toBe("omni-1.2-flash");
    expect(projected.videoProviders[0]?.modelEnv).toBe("FLOW2API_VIDEO_MODEL");
    expect(projected.videoProviders[0]?.maxConcurrency).toBe(5);

    // Round-trip v5 -> v4 -> v5 merges back into ONE resource entry preserving modelEnvs
    const v4 = unifiedResourcesToPluginRegistryConfig({
      schemaVersion: 5,
      mode: "headless_pluggable",
      resources: [baseFlow],
    });
    expect(v4.imageProviders).toHaveLength(1);
    expect(v4.videoProviders).toHaveLength(1);
    const v5Again = pluginRegistryToUnifiedResources(v4);
    expect(v5Again.resources).toHaveLength(1);
    expect(v5Again.resources[0]?.tags).toEqual(
      expect.arrayContaining(["category:image_provider", "category:video_provider"]),
    );
    expect((v5Again.resources[0]?.config.image as { modelEnv?: string })?.modelEnv).toBe(
      "FLOW2API_IMAGE_MODEL",
    );
    expect((v5Again.resources[0]?.config.video as { modelEnv?: string })?.modelEnv).toBe(
      "FLOW2API_VIDEO_MODEL",
    );

    // Duplicate IDs within the SAME video pool (or colliding with a tool pool) must still throw
    expect(() =>
      validatePluginRegistryConfig({
        videoProviders: [v4.videoProviders[0], v4.videoProviders[0]],
      }),
    ).toThrow(PluginRegistryError);
    expect(() =>
      validatePluginRegistryConfig({
        mediaTools: [
          {
            id: "google-flow",
            name: "Colliding Tool",
            category: "media_processor",
            enabled: false,
            required: false,
            args: [],
            probeArgs: [],
            notes: "",
          },
        ],
        videoProviders: [v4.videoProviders[0]],
      }),
    ).toThrow(PluginRegistryError);

    // Base registry loads cleanly through loadRootPluginRegistry
    const loadedBase = loadRootPluginRegistry(repoRoot, {
      configPath: "resources/registry/agentforge.resources.json",
      hydrateContext: false,
    });
    expect(loadedBase.config.imageProviders.some((p) => p.id === "google-flow")).toBe(true);
    expect(loadedBase.config.videoProviders.some((p) => p.id === "google-flow")).toBe(true);
    // Ensure we never break existing comfyui isolation
    expect(loadedBase.config.imageProviders.some((p) => p.id === "comfyui-mcp")).toBe(true);
    expect(loadedBase.config.videoProviders.some((p) => p.id === "comfyui-video-mcp")).toBe(true);

    // Verify local override loads when present with enabled: true and maxConcurrency: 5
    const unifiedLoaded = loadUnifiedResourceRegistry(repoRoot, { hydrateContext: false }).unified;
    const localFlow = unifiedLoaded.resources.find((r) => r.id === "google-flow");
    expect(localFlow).toBeDefined();
    expect(localFlow?.config.maxConcurrency).toBe(5);
  });

  it("extracts Gemini inlineData, fileData, and markdown URL media outputs and checks magic bytes", () => {
    expect(detectFlowMediaExtension(TINY_PNG)).toBe(".png");
    expect(detectFlowMediaExtension(TINY_MP4)).toBe(".mp4");

    expect(
      extractGeminiMediaOutputs(
        {
          candidates: [
            {
              content: {
                parts: [
                  { fileData: { fileUri: "https://cdn.example/a.mp4", mimeType: "video/mp4" } },
                ],
              },
            },
          ],
        },
        "video",
      )[0],
    ).toMatchObject({ kind: "url", url: "https://cdn.example/a.mp4", mimeType: "video/mp4" });

    expect(
      extractGeminiMediaOutputs(
        {
          candidates: [
            {
              content: {
                parts: [{ text: "![img](https://cdn.example/a.png)" }],
              },
            },
          ],
        },
        "image",
      )[0],
    ).toMatchObject({ kind: "url", url: "https://cdn.example/a.png" });
  });

  it("executes Layer-2A driver and both Layer-2B image & video registries against a mock Flow2API server", async () => {
    const mock = await startMockFlow2ApiServer();
    const outDir = makeTmpDir("af-gflow-");
    const secret = "sk-mock-secret-flow2api-9999";
    const env = {
      FLOW2API_BASE_URL: mock.baseUrl,
      FLOW2API_API_KEY: secret,
    };

    const adapter = defaultResourcePluginRegistry.get("google_flow_http_api");
    expect(adapter).toBeDefined();
    expect(() => adapter!.validateConfig?.({ apiKey: secret })).toThrow(/environment variable/i);
    expect(() => adapter!.validateConfig?.({ maxConcurrency: 99 })).toThrow(/maxConcurrency/i);

    const entry = ResourcePoolEntrySchema.parse({
      id: "google-flow",
      name: "Google Flow Mock",
      adapterId: "google_flow_http_api",
      enabled: true,
      tags: ["domain:image", "domain:video"],
      binding: {
        kind: "http_api",
        baseUrlEnv: "FLOW2API_BASE_URL",
        apiKeyEnv: "FLOW2API_API_KEY",
      },
      config: { maxConcurrency: 5 },
    });

    const probe = await adapter!.probe(entry, { repoRoot, env });
    expect(probe.available).toBe(true);
    expect(probe.status).toBe("ready");
    expect(probe.detail).not.toContain(secret);

    const listRes = await defaultToolDriverRegistry.invoke(
      GOOGLE_FLOW_DRIVER_ID,
      { id: "google-flow", enabled: true, config: { maxConcurrency: 5 } },
      { action: "list_models", env },
    );
    expect(listRes.ok).toBe(true);
    expect(mock.captured.find((r) => r.url === "/v1beta/models")?.auth).toBe(`Bearer ${secret}`);

    // Image generation through ImageProviderRegistry (temporarily set env)
    const prevBase = process.env.FLOW2API_BASE_URL;
    const prevKey = process.env.FLOW2API_API_KEY;
    process.env.FLOW2API_BASE_URL = mock.baseUrl;
    process.env.FLOW2API_API_KEY = secret;
    try {
      const projected = projectLegacyResourcePools([entry], defaultResourcePluginRegistry);
      const imgOut = path.join(outDir, "frame.png");
      const imgRes = await defaultImageProviderRegistry.execute(
        {
          schemaVersion: 4,
          mode: "headless_pluggable",
          brains: [],
          imageProviders: projected.imageProviders,
          videoProviders: projected.videoProviders,
          modelingTools: [],
          browserCapture: [],
          audioTools: [],
          mediaTools: [],
          gameTools: [],
          engines: [],
          skills: [],
          assetPacks: [],
          workers: { enabled: false, notes: "", executors: {} },
        },
        projected.imageProviders[0]!,
        {
          projectId: "p1",
          prompt: "A glass prism in sunlight",
          mediaKind: "image",
          width: 1024,
          height: 1024,
          outputPath: imgOut,
        },
      );
      expect(imgRes.ok).toBe(true);
      expect(fs.existsSync(imgOut)).toBe(true);
      expect(
        (
          await defaultToolDriverRegistry
            .get(GOOGLE_FLOW_DRIVER_ID)
            ?.verifyArtifact?.({ filePath: imgOut })
        )?.ok,
      ).toBe(true);

      // Video generation through VideoGenProviderRegistry
      const vidMod = defaultVideoGenProviderRegistry.resolveForProvider(
        projected.videoProviders[0]!,
      );
      expect(vidMod.id).toBe("google-flow");
      const caps = await vidMod.discoverCapabilities?.(projected.videoProviders[0]!);
      expect(caps?.ok).toBe(true);
      expect(caps?.models).toContain("omni-1.2-flash");

      const vidOut = path.join(outDir, "clip.mp4");
      const vidRes = await vidMod.generate(projected.videoProviders[0]!, {
        prompt: "Camera glides over calm water",
        mode: "t2v",
        durationSec: 5,
        aspectRatio: "16:9",
        resolution: "720p",
        outputPath: vidOut,
      });
      expect(vidRes.status).toBe("succeeded");
      expect(fs.existsSync(vidOut)).toBe(true);
      expect(
        (
          await defaultToolDriverRegistry
            .get(GOOGLE_FLOW_DRIVER_ID)
            ?.verifyArtifact?.({ filePath: vidOut })
        )?.ok,
      ).toBe(true);

      // Veo 3.1 Lite rejects invalid duration (must be 4/6/8)
      await expect(
        vidMod.generate(projected.videoProviders[0]!, {
          prompt: "Test",
          model: "veo-3.1-lite",
          mode: "t2v",
          durationSec: 5,
          outputPath: path.join(outDir, "bad.mp4"),
        }),
      ).rejects.toThrow(/4, 6, 8/);
    } finally {
      if (prevBase === undefined) delete process.env.FLOW2API_BASE_URL;
      else process.env.FLOW2API_BASE_URL = prevBase;
      if (prevKey === undefined) delete process.env.FLOW2API_API_KEY;
      else process.env.FLOW2API_API_KEY = prevKey;
    }
  });
});
