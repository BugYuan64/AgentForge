import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createControlMcpServer } from "../../adapters/controlMcp.js";
import { createGameHandlers } from "../../domains/game/src/mcp/server.js";
import { ImageDefaultsStore } from "../../domains/image/src/imageJobLedger.js";
import { createImageHandlers } from "../../domains/image/src/mcp/server.js";
import { createModelingHandlers } from "../../domains/modeling/src/mcp/server.js";
import { createMediaHandlers } from "../../domains/video/src/mcp/server.js";
import {
  ASPECT_DIMENSIONS,
  ReferenceProtocolRequestSchema,
  StoryboardSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import {
  buildDiffusionProviderRoster,
  resolveEffectiveDiffusionParams,
} from "../../domains/video/src/video-diffusion/diffusionDefaults.js";
import { BUILT_IN_VIDEO_PROVIDER_TEMPLATES } from "../../domains/video/src/video-diffusion/videoGenProviders.js";
import {
  DiffusionDefaultsStore,
  resolveDiffusionDefaultsPath,
} from "../../platform/config/diffusionDefaultsStore.js";
import { loadRootPluginRegistry } from "../../platform/config/registryKernel.js";
import "../../platform/drivers/chromiumDriver.js";
import "../../platform/drivers/ffmpegDriver.js";
import { buildResourceProviderFromMeta } from "../../platform/plugins/capabilityProvider.js";
import {
  buildResourceCardsFromConfig,
  defaultResourceCardCatalog,
  describeResourceFromConfig,
} from "../../platform/resources/resourceCard.js";
import {
  buildDefaultImageProviders,
  MUSE_IMAGE_2_PROFILES,
  resolveImageRequestResolution,
  runOpenAiCompatibleImageGeneration,
  SUNBURST_26_PROFILES,
} from "../../resources/src/index.js";

const REPO_ROOT = process.cwd();
const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix = "af-rc4k-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Minimal valid 1x1 PNG bytes
const PNG_1X1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

// Minimal valid RIFF/WEBP header (>12 bytes)
const WEBP_HEADER = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x1a, 0x00, 0x00, 0x00]),
  Buffer.from("WEBPVP8 ", "ascii"),
  Buffer.alloc(16, 0),
]);

afterEach(async () => {
  for (const srv of servers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Muse default, 1K/2K/4K resolution tables, 4K Remotion, diffusion anti-pollution & Resource Cards", () => {
  it("sets muse-image as enabled default across catalog defaults and all committed/local configs with verified Muse & Sunburst tables", () => {
    const defaults = buildDefaultImageProviders();
    const muse = defaults.find((p) => p.id === "muse-image");
    const brain = defaults.find((p) => p.id === "external-brain-image-gen");
    const codex = defaults.find((p) => p.id === "codex-image");

    expect(muse?.enabled).toBe(true);
    expect(muse?.isDefault).toBe(true);
    expect(muse?.defaultModel).toBe("muse/muse-image-2.0");
    expect(muse?.maxLongEdge).toBe(4096);
    expect(muse?.resolutionProfiles).toEqual(MUSE_IMAGE_2_PROFILES);

    expect(brain?.enabled).toBe(true);
    expect(brain?.isDefault).toBe(false);

    expect(codex?.kind).toBe("codex_cli");
    expect(codex?.maxLongEdge).toBe(3840);
    expect(codex?.resolutionProfiles).toEqual(SUNBURST_26_PROFILES);

    // Verify root v3, v5, and domain slices all agree on muse-image default
    const v3 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "agentforge.plugins.json"), "utf8"));
    const v3Muse = v3.imageProviders.find((p: { id: string }) => p.id === "muse-image");
    const v3Brain = v3.imageProviders.find(
      (p: { id: string }) => p.id === "external-brain-image-gen",
    );
    expect(v3Muse.enabled).toBe(true);
    expect(v3Muse.isDefault).toBe(true);
    expect(v3Brain.isDefault).toBe(false);

    const v5 = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "resources/registry/agentforge.resources.json"), "utf8"),
    );
    const v5Muse = v5.resources.find((r: { id: string }) => r.id === "muse-image");
    expect(v5Muse.enabled).toBe(true);
    expect(v5Muse.isDefault).toBe(true);
    expect(v5Muse.tags).not.toContain("governance:opt_in_disabled");

    for (const rel of ["domains/image/image.plugins.json", "domains/video/video.plugins.json"]) {
      const slice = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"));
      const m = slice.pools.imageProviders.find((p: { id: string }) => p.id === "muse-image");
      expect(m?.enabled).toBe(true);
      expect(m?.isDefault).toBe(true);
    }
  });

  it("resolves Muse Image 2.0 & Sunburst 2.6 1K/2K/4K sizes accurately and preserves explicit user dimensions", () => {
    const defaults = buildDefaultImageProviders();
    const muse = defaults.find((p) => p.id === "muse-image")!;
    const codex = defaults.find((p) => p.id === "codex-image")!;

    // Muse Image 2.0: 1K/2K/4K table + portrait transposition
    expect(
      resolveImageRequestResolution(muse, { aspectRatio: "1:1", resolutionTier: "1K" }),
    ).toMatchObject({ width: 1600, height: 1600, size: "1600x1600", format: "webp" });
    expect(
      resolveImageRequestResolution(muse, { aspectRatio: "1:1", stage: "draft" }),
    ).toMatchObject({ width: 2048, height: 2048, size: "2048x2048", tier: "2K", format: "webp" });
    expect(
      resolveImageRequestResolution(muse, { aspectRatio: "16:9", stage: "draft" }),
    ).toMatchObject({ width: 2048, height: 1152, size: "2048x1152", tier: "2K", format: "webp" });
    expect(resolveImageRequestResolution(muse, { aspectRatio: "1:1" })).toMatchObject({
      width: 4096,
      height: 4096,
      size: "4096x4096",
      tier: "4K",
      stage: "final",
      quality: "high",
      format: "png",
    });
    expect(resolveImageRequestResolution(muse, { aspectRatio: "16:9" })).toMatchObject({
      width: 4096,
      height: 2304,
      size: "4096x2304",
      tier: "4K",
      format: "png",
    });
    expect(resolveImageRequestResolution(muse, { aspectRatio: "9:16" })).toMatchObject({
      width: 2304,
      height: 4096,
      size: "2304x4096",
      tier: "4K",
      format: "png",
    });

    // Sunburst 2.6 (codex-image): 1K/2K/4K table
    expect(
      resolveImageRequestResolution(codex, { aspectRatio: "1:1", resolutionTier: "1K" }),
    ).toMatchObject({ width: 1254, height: 1254, size: "1254x1254", format: "png" });
    expect(
      resolveImageRequestResolution(codex, { aspectRatio: "16:9", stage: "draft" }),
    ).toMatchObject({ width: 2048, height: 1152, size: "2048x1152", tier: "2K", format: "png" });
    expect(resolveImageRequestResolution(codex, { aspectRatio: "1:1" })).toMatchObject({
      width: 2880,
      height: 2880,
      size: "2880x2880",
      tier: "4K",
      format: "png",
    });
    expect(resolveImageRequestResolution(codex, { aspectRatio: "16:9" })).toMatchObject({
      width: 3840,
      height: 2160,
      size: "3840x2160",
      tier: "4K",
      format: "png",
    });

    // Explicit user dimensions always win verbatim
    expect(
      resolveImageRequestResolution(muse, { width: 1280, height: 720, aspectRatio: "16:9" }),
    ).toMatchObject({
      width: 1280,
      height: 720,
      size: "1280x720",
      source: "explicit_dimensions",
    });
  });

  it("sends exact pixel size over HTTP and fixes URL-downloaded WEBP vs PNG file extension", async () => {
    const receivedSizes: string[] = [];
    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/images/generations") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { size?: string };
          receivedSizes.push(String(body.size ?? ""));
          const addr = server.address() as { port: number };
          const url =
            body.size === "2048x1152"
              ? `http://127.0.0.1:${addr.port}/download/draft`
              : `http://127.0.0.1:${addr.port}/download/final`;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: [{ url }] }));
        });
        return;
      }
      if (req.url === "/download/draft") {
        res.writeHead(200, { "Content-Type": "image/webp" });
        res.end(WEBP_HEADER);
        return;
      }
      if (req.url === "/download/final") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(PNG_1X1);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const muse = buildDefaultImageProviders().find((p) => p.id === "muse-image")!;
    const outDir = makeTempDir("af-muse-http-");
    const env = {
      MUSE_BASE_URL: `http://127.0.0.1:${port}/v1`,
      MUSE_API_KEY: "test-key",
      MUSE_IMAGE_MODEL: "muse/muse-image-2.0",
    };

    const draftRes = await runOpenAiCompatibleImageGeneration({
      provider: muse,
      prompt: "Studio ceramic lamp",
      width: 2048,
      height: 1152,
      stage: "draft",
      outputPath: path.join(outDir, "draft.png"),
      env,
    });
    expect(draftRes.outputPath?.endsWith(".webp")).toBe(true);
    expect(fs.existsSync(draftRes.outputPath!)).toBe(true);

    const finalRes = await runOpenAiCompatibleImageGeneration({
      provider: muse,
      prompt: "Studio ceramic lamp",
      width: 4096,
      height: 2304,
      stage: "final",
      outputPath: path.join(outDir, "final.png"),
      env,
    });
    expect(finalRes.outputPath?.endsWith(".png")).toBe(true);
    expect(fs.existsSync(finalRes.outputPath!)).toBe(true);

    expect(receivedSizes).toEqual(["2048x1152", "4096x2304"]);
  });

  it("prevents ImageDefaultsStore draft or lower-res final runs from polluting 4K final defaults", () => {
    const dir = makeTempDir("af-img-def-");
    const store = new ImageDefaultsStore(dir);

    store.write({ providerId: "muse-image", width: 4096, height: 2304 }, { stage: "final" });
    store.write({ providerId: "muse-image", width: 2048, height: 1152 }, { stage: "draft" });
    store.write({ providerId: "muse-image", width: 1600, height: 1600 }, { stage: "final" });

    const saved = store.read()!;
    expect(saved.width).toBe(4096);
    expect(saved.height).toBe(2304);
    expect(saved.finalWidth).toBe(4096);
    expect(saved.finalHeight).toBe(2304);
    expect(saved.draftWidth).toBe(2048);
    expect(saved.draftHeight).toBe(1152);
  });

  it("upgrades Remotion programmatic video defaults to 4K (3840x2160) while allowing 4096 reference plates", () => {
    expect(ASPECT_DIMENSIONS["16:9"]).toEqual({ width: 3840, height: 2160 });
    expect(ASPECT_DIMENSIONS["9:16"]).toEqual({ width: 2160, height: 3840 });
    expect(ASPECT_DIMENSIONS["1:1"]).toEqual({ width: 2160, height: 2160 });

    const sb = StoryboardSchema.parse({
      title: "4K Test",
      category: "product_promo",
      shots: [
        {
          id: "s1",
          kind: "custom",
          customFile: "shots/s1.tsx",
          title: "Intro",
          durationInFrames: 90,
          props: {},
        },
      ],
    });
    expect(sb.width).toBe(3840);
    expect(sb.height).toBe(2160);

    const refReq = ReferenceProtocolRequestSchema.parse({
      projectId: "p1",
      prompt: "4K hero plate",
      width: 4096,
      height: 2304,
      outputPath: "out.png",
    });
    expect(refReq.width).toBe(4096);
    expect(refReq.height).toBe(2304);
  });

  it("forbids lastStage='draft' and low-res final pollution and enforces direct_final vs draft_then_upscale workflow", () => {
    const dataRoot = makeTempDir("af-diff-anti-");
    const storePath = resolveDiffusionDefaultsPath(dataRoot);
    const store = new DiffusionDefaultsStore(storePath);

    // 1. Draft write-back must NEVER set lastStage="draft"
    const draftWb = store.recordVideoLastUsed({
      jobId: "job-draft",
      providerId: "kling-cli",
      stage: "draft",
      submittedAtMs: 1000,
      patch: { resolution: "480p", durationSec: 5 },
      minFinalResolution: "1080p",
    });
    expect(draftWb.skippedFields).toContain("lastStage:no_draft_pollution");
    expect(store.read().videoProviders["kling-cli"]?.lastStage).toBeUndefined();
    expect(store.read().videoProviders["kling-cli"]?.draftResolution).toBe("480p");

    // 2. Low-res final on an empty finalResolution slot must NEVER pollute finalResolution below minFinalResolution
    const lowFinalWb = store.recordVideoLastUsed({
      jobId: "job-low-final",
      providerId: "muse-video2",
      stage: "final",
      submittedAtMs: 2000,
      patch: { resolution: "720p", durationSec: 6 },
      minFinalResolution: "1080p",
    });
    expect(lowFinalWb.skippedFields).toContain("finalResolution:no_downgrade");
    expect(store.read().videoProviders["muse-video2"]?.finalResolution).toBeUndefined();

    // 3. Even if a legacy file has lastStage:"draft" & finalResolution:"720p", resolver ignores both
    const legacyPoisoned = {
      ...store.read(),
      videoProviders: {
        "muse-video2": {
          params: { mode: "i2v" as const },
          draftResolution: "480p" as const,
          finalResolution: "720p" as const,
          lastStage: "draft" as const,
          fieldMeta: {},
          updatedAt: new Date().toISOString(),
        },
        "kling-cli": {
          params: { mode: "i2v" as const },
          draftResolution: "480p" as const,
          finalResolution: "720p" as const,
          lastStage: "draft" as const,
          fieldMeta: {},
          updatedAt: new Date().toISOString(),
        },
      },
    };

    const muse = {
      ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "muse-video2")!,
      enabled: true,
    };
    const kling = {
      ...BUILT_IN_VIDEO_PROVIDER_TEMPLATES.find((p) => p.id === "kling-cli")!,
      enabled: true,
    };

    // Unspecified stage -> always final @ highest supported resolution (1080p)
    const museDefault = resolveEffectiveDiffusionParams({
      provider: muse,
      defaults: legacyPoisoned,
    });
    expect(museDefault.stage).toBe("final");
    expect(museDefault.effective.resolution).toBe("1080p");

    // Non-explicit storyboard stage:"draft" on Muse (supportsDraftToFinal:false) upgrades to direct final
    const museFromStoryboardDraft = resolveEffectiveDiffusionParams({
      provider: muse,
      defaults: legacyPoisoned,
      storyboard: { stage: "draft" },
    });
    expect(museFromStoryboardDraft.stage).toBe("final");
    expect(museFromStoryboardDraft.effective.resolution).toBe("1080p");

    // Explicit user draft on Muse STILL wins (user explicit params always win)
    const museExplicitDraft = resolveEffectiveDiffusionParams({
      provider: muse,
      defaults: legacyPoisoned,
      draftOnly: true,
      explicit: { resolution: "720p" },
    });
    expect(museExplicitDraft.stage).toBe("draft");
    expect(museExplicitDraft.effective.resolution).toBe("720p");

    // Kling (supportsDraftToFinal:true) allows storyboard draft -> 480p
    const klingDraft = resolveEffectiveDiffusionParams({
      provider: kling,
      defaults: legacyPoisoned,
      storyboard: { stage: "draft" },
    });
    expect(klingDraft.stage).toBe("draft");
    expect(klingDraft.effective.resolution).toBe("480p");

    // Roster surfaces recommendedWorkflow & summary
    const roster = buildDiffusionProviderRoster({ dataRoot, providers: [kling, muse] });
    const klingSummary = roster.providers.find((p) => p.providerId === "kling-cli")!;
    const museSummary = roster.providers.find((p) => p.providerId === "muse-video2")!;
    expect(klingSummary.recommendedWorkflow).toBe("draft_then_upscale");
    expect(museSummary.recommendedWorkflow).toBe("direct_final");
    expect(klingSummary.summary?.length).toBeGreaterThan(10);
    expect(museSummary.summary?.length).toBeGreaterThan(10);
  });

  it("exposes complete two-tier progressive-disclosure Resource Cards across all 4 domains, Control Plane, Layer-2A & Layer-2B", async () => {
    // 1. Canonical catalog covers all 32 resources + 5 executors + brain with zero empty summaries
    const rootLoaded = loadRootPluginRegistry(REPO_ROOT, { hydrateContext: false });
    const allCards = buildResourceCardsFromConfig(rootLoaded.config);
    expect(allCards.length).toBeGreaterThanOrEqual(37);
    expect(defaultResourceCardCatalog.list().length).toBeGreaterThanOrEqual(38);
    for (const card of allCards) {
      expect(card.summary.trim().length).toBeGreaterThan(10);
    }

    // 2. Setup hint separation: ready resources hide setupHint on L1 summary; disabled resources show setupHint
    const museDetail = describeResourceFromConfig(rootLoaded.config, "muse-image")!;
    expect(museDetail.whenToUse.length).toBeGreaterThan(10);
    expect(museDetail.capabilities.maxLongEdge).toBe(4096);
    expect(museDetail.setup?.hint).toBeTruthy();

    const readyCard = allCards.find((c) => c.id === "ffmpeg")!;
    expect(readyCard.enabled).toBe(true);
    expect(readyCard.setupHint).toBeUndefined();

    const disabledCard = allCards.find((c) => c.id === "comfyui-mcp")!;
    expect(disabledCard.enabled).toBe(false);
    expect(disabledCard.setupHint).toBeTruthy();

    // 3. Layer-2A workerSkillRefs surface in L2 describe_resource
    const ffmpegDetail = describeResourceFromConfig(rootLoaded.config, "ffmpeg")!;
    expect(ffmpegDetail.linkedSkills.map((s) => s.skillId)).toContain("image-editing-and-qc");
    const chromiumDetail = describeResourceFromConfig(rootLoaded.config, "chromium")!;
    expect(chromiumDetail.linkedSkills.map((s) => s.skillId)).toContain(
      "precision-html-typography",
    );

    // 4. Layer-2B projection uses clean summary without setup noise on enabled providers
    const l2bEnabled = buildResourceProviderFromMeta(
      {
        id: "muse-image",
        domain: "image",
        pool: "imageProviders",
        resourceSetId: "image.generate",
        adapterId: "image",
        name: "Muse Image",
        description: "fallback",
        features: ["image"],
        outputKinds: ["image_png"],
        requiredTools: ["muse-image"],
        priority: 120,
        estimatedCost: "low",
        notes: "Disabled by default. Set MUSE_BASE_URL in .env.",
      },
      true,
    );
    expect(l2bEnabled.description).toContain("4096");
    expect(l2bEnabled.setupHint).toBeUndefined();

    // 5. All 4 Domain MCP handlers + Control Plane expose symmetric progressive disclosure
    const dataRoot = makeTempDir("af-cards-mcp-");

    // Image domain
    const imgCtx = createImageHandlers({ repoRoot: REPO_ROOT, dataRoot });
    try {
      const info = await imgCtx.handlers.image_env({ action: "info" });
      expect(Array.isArray((info.data as { resourceCards?: unknown[] }).resourceCards)).toBe(true);

      const listProv = await imgCtx.handlers.image_catalog({ action: "list_providers" });
      const providers = (
        listProv.data as {
          providers: Array<{ providerId: string; summary?: string; maxLongEdge?: number }>;
        }
      ).providers;
      const museProv = providers.find((p) => p.providerId === "muse-image");
      expect(museProv?.summary?.length).toBeGreaterThan(10);
      expect(museProv?.maxLongEdge).toBe(4096);

      const provCaps = await imgCtx.handlers.image_catalog({
        action: "provider_capabilities",
        providerId: "codex-image",
      });
      expect((provCaps.data as { id?: string; capabilities?: { maxLongEdge?: number } }).id).toBe(
        "codex-image",
      );
      expect(
        (provCaps.data as { capabilities?: { maxLongEdge?: number } }).capabilities?.maxLongEdge,
      ).toBe(3840);

      const desc = await imgCtx.handlers.image_env({
        action: "describe_resource",
        resourceId: "muse-image",
      });
      expect((desc.data as { id?: string }).id).toBe("muse-image");
    } finally {
      imgCtx.close();
    }

    // Video domain
    const mediaCtx = createMediaHandlers({ repoRoot: REPO_ROOT, dataRoot });
    try {
      const regSummary = await mediaCtx.handlers.media_env!({ action: "registry" });
      const regData = regSummary.data as {
        imageProviders: Array<{ id: string; summary?: string }>;
        engines?: Array<{ id: string; summary?: string }>;
      };
      expect(regData.imageProviders.find((p) => p.id === "muse-image")?.summary).toBeTruthy();
      expect(regData.engines?.length).toBeGreaterThan(0);

      const mediaDesc = await mediaCtx.handlers.media_env!({
        action: "describe_resource",
        resourceId: "kling-cli",
      });
      expect((mediaDesc.data as { id?: string; linkedSkills?: unknown[] }).id).toBe("kling-cli");

      const vidCaps = await mediaCtx.handlers.media_produce!({
        action: "provider_capabilities",
        providerId: "muse-video2",
      });
      expect((vidCaps.data as { recommendedWorkflow?: string }).recommendedWorkflow).toBe(
        "direct_final",
      );
      expect((vidCaps.data as { resourceCard?: { id?: string } }).resourceCard?.id).toBe(
        "muse-video2",
      );
    } finally {
      mediaCtx.close();
    }

    // Modeling domain
    const modCtx = createModelingHandlers({ repoRoot: REPO_ROOT, dataRoot });
    try {
      const modInfo = await modCtx.handlers.modeling_env!({ action: "info" });
      expect(Array.isArray((modInfo.data as { resourceCards?: unknown[] }).resourceCards)).toBe(
        true,
      );
      const modDesc = await modCtx.handlers.modeling_env!({
        action: "describe_resource",
        resourceId: "sculta-mcp",
      });
      expect((modDesc.data as { id?: string; summary?: string }).id).toBe("sculta-mcp");
      expect((modDesc.data as { summary?: string }).summary?.length).toBeGreaterThan(10);
    } finally {
      modCtx.close();
    }

    // Game domain
    const gameCtx = createGameHandlers({ repoRoot: REPO_ROOT, dataRoot });
    try {
      const gameInfo = await gameCtx.handlers.game_env!({ action: "info" });
      expect(Array.isArray((gameInfo.data as { resourceCards?: unknown[] }).resourceCards)).toBe(
        true,
      );
      const gameDesc = await gameCtx.handlers.game_env!({
        action: "describe_resource",
        resourceId: "godot",
      });
      expect((gameDesc.data as { id?: string; summary?: string }).id).toBe("godot");
      expect((gameDesc.data as { summary?: string }).summary?.length).toBeGreaterThan(10);
    } finally {
      gameCtx.close();
    }

    // Control Plane (full MCP callTool + videocreator://resource-cards verification)
    const ctrl = createControlMcpServer({ repoRoot: REPO_ROOT, dataRoot });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const ctrlClient = new Client({ name: "rc4k-test", version: "1.0.0" });
    await Promise.all([ctrl.server.connect(serverTransport), ctrlClient.connect(clientTransport)]);
    try {
      const listed = await ctrlClient.callTool({
        name: "platform_capabilities",
        arguments: { action: "list_resources", workspaceKind: "image" },
      });
      const listedJson = JSON.parse(
        (listed.content as Array<{ type: string; text?: string }>)[0]?.text ?? "{}",
      ) as { count: number; cards: Array<{ id: string; summary: string }> };
      expect(listedJson.count).toBeGreaterThan(0);
      expect(listedJson.cards.some((c) => c.id === "muse-image")).toBe(true);

      const described = await ctrlClient.callTool({
        name: "platform_capabilities",
        arguments: { action: "describe_resource", resourceId: "muse-image" },
      });
      const descJson = JSON.parse(
        (described.content as Array<{ type: string; text?: string }>)[0]?.text ?? "{}",
      ) as { id: string; capabilities?: { maxLongEdge?: number } };
      expect(descJson.id).toBe("muse-image");
      expect(descJson.capabilities?.maxLongEdge).toBe(4096);

      const cardsResource = await ctrlClient.readResource({ uri: "videocreator://resource-cards" });
      const cardsPayload = JSON.parse(
        (cardsResource.contents[0] as { text?: string })?.text ?? "{}",
      ) as { cards?: Array<{ id: string }> };
      expect(cardsPayload.cards?.length).toBeGreaterThanOrEqual(37);
    } finally {
      await ctrlClient.close();
      await ctrl.server.close();
    }
  });
});
