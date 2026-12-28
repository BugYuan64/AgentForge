import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createImageHandlers } from "../../domains/image/src/mcp/server.js";
import { runThreeStageDiffusionBatch } from "../../domains/video/src/video-diffusion/batchScheduler.js";
import {
  DiffusionProviderPluginSchema,
  PluginRegistryConfigSchema,
  VideoProviderPluginSchema,
} from "../../platform/contracts/pluginRegistry.js";
import {
  acquireSharedProviderSlot,
  classifyProviderNodeFailure,
  getSharedProviderInFlight,
  isSharedProviderDegraded,
  markSharedProviderDegraded,
  markSharedProviderHealthy,
  ProviderPoolTracker,
  resetSharedProviderPoolState,
  selectLeastUtilizedProvider,
} from "../../platform/core/providerPool.js";
import type { UnifiedResourceRegistryFileInput } from "../../platform/resources/contracts.js";
import {
  pluginRegistryToUnifiedResources,
  unifiedResourcesToPluginRegistryConfig,
} from "../../platform/resources/migration.js";
import { loadUnifiedResourceRegistry } from "../../platform/resources/storage.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockImageServer(options: {
  delayMs?: number;
  failStatus?: number;
  onRequest?: (activeNow: number) => void;
}) {
  let active = 0;
  let peak = 0;
  let hits = 0;
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || !req.url?.includes("/images/generations")) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    req.resume();
    req.on("end", () => {
      hits += 1;
      active += 1;
      peak = Math.max(peak, active);
      options.onRequest?.(active);
      setTimeout(() => {
        active -= 1;
        if (options.failStatus) {
          res.statusCode = options.failStatus;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: { message: `HTTP ${options.failStatus} mock outage` } }));
          return;
        }
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            data: [{ b64_json: TINY_PNG.toString("base64") }],
          }),
        );
      }, options.delayMs ?? 40);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    getHits: () => hits,
    getPeak: () => peak,
    resetStats: () => {
      hits = 0;
      peak = 0;
    },
  };
}

afterEach(async () => {
  resetSharedProviderPoolState();
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("providerPool core helpers", () => {
  it("distributes 7 concurrent items proportionally across 5 + 2 nodes", () => {
    const nodes = [
      { id: "muse-a", maxConcurrency: 5, isDefault: true, failoverGroup: "muse" },
      { id: "muse-b", maxConcurrency: 2, isDefault: false, failoverGroup: "muse" },
    ];
    const inFlight = new Map<string, number>([
      ["muse-a", 0],
      ["muse-b", 0],
    ]);
    for (let i = 0; i < 7; i++) {
      const picked = selectLeastUtilizedProvider(nodes, {
        getInFlight: (id) => inFlight.get(id) ?? 0,
      });
      expect(picked).toBeDefined();
      inFlight.set(picked!.id, (inFlight.get(picked!.id) ?? 0) + 1);
    }
    expect(inFlight.get("muse-a")).toBe(5);
    expect(inFlight.get("muse-b")).toBe(2);
    expect(
      selectLeastUtilizedProvider(nodes, { getInFlight: (id) => inFlight.get(id) ?? 0 }),
    ).toBeUndefined();
  });

  it("classifies node outages separately from caller validation errors", () => {
    expect(
      classifyProviderNodeFailure(new Error("Image generation failed (HTTP 503)")).isHardOutage,
    ).toBe(true);
    expect(classifyProviderNodeFailure(new Error("HTTP 429 Too Many Requests")).isRateLimited).toBe(
      true,
    );
    expect(
      classifyProviderNodeFailure(new Error("ECONNREFUSED 127.0.0.1:8080")).isNodeFailure,
    ).toBe(true);
    expect(classifyProviderNodeFailure(new Error("UPSTREAM_QUEUE_STALLED")).isHardOutage).toBe(
      true,
    );

    expect(
      classifyProviderNodeFailure(new Error("HTTP video provider requires durationSec >= 4s"))
        .isNodeFailure,
    ).toBe(false);
    expect(
      classifyProviderNodeFailure(new Error("sizeOverride must be WIDTHxHEIGHT")).isNodeFailure,
    ).toBe(false);
    expect(
      classifyProviderNodeFailure(new Error("Provider does not support mode 'full_ref'"))
        .isNodeFailure,
    ).toBe(false);
    expect(
      classifyProviderNodeFailure(new Error("job 500 finished bad format")).isNodeFailure,
    ).toBe(false);
  });

  it("tracks shared runtime slots, degradation state, and summary report", () => {
    const release = acquireSharedProviderSlot("video", "muse-video2");
    expect(getSharedProviderInFlight("video", "muse-video2")).toBe(1);
    release();
    release();
    expect(getSharedProviderInFlight("video", "muse-video2")).toBe(0);

    markSharedProviderDegraded("video", "muse-video2", "HTTP 503", 10_000, 1000);
    expect(isSharedProviderDegraded("video", "muse-video2", 2000).degraded).toBe(true);
    markSharedProviderHealthy("video", "muse-video2");
    expect(isSharedProviderDegraded("video", "muse-video2", 2000).degraded).toBe(false);

    const tracker = new ProviderPoolTracker([
      { id: "muse-video2", maxConcurrency: 5 },
      { id: "muse-video2-b", maxConcurrency: 2 },
    ]);
    tracker.recordAttempt("muse-video2");
    tracker.recordFailure("muse-video2", "HTTP 503", true);
    tracker.recordFailover({
      itemKey: "s1",
      fromProviderId: "muse-video2",
      toProviderId: "muse-video2-b",
      reason: "HTTP 503",
      stage: "submit",
    });
    tracker.recordAttempt("muse-video2-b");
    tracker.recordSuccess("muse-video2-b");
    const summary = tracker.buildSummary();
    expect(summary.degradedProviders).toHaveLength(1);
    expect(summary.failovers).toHaveLength(1);
    expect(summary.failoverReport).toContain("muse-video2");
    expect(summary.failoverReport).toContain("muse-video2-b");
  });
});

describe("plugin registry schema round-trip", () => {
  it("loads the dual Muse image pool from the default v5 registry path", () => {
    const repoRoot = makeTempDir("af-img-v5-registry-");
    const configPath = path.join(repoRoot, "resources/registry/agentforge.resources.json");
    writeImagePoolFixture(configPath);

    const loaded = loadUnifiedResourceRegistry(repoRoot, { hydrateContext: false });
    expect(loaded).toMatchObject({ configPath, sourceSchemaVersion: 5 });
    expect(unifiedResourcesToPluginRegistryConfig(loaded.unified).imageProviders).toMatchObject([
      { id: "muse-image", maxConcurrency: 5, failoverGroup: "muse-image", isDefault: true },
      { id: "muse-image-b", maxConcurrency: 2, failoverGroup: "muse-image", isDefault: false },
    ]);
  });

  it("preserves maxConcurrency (up to 32) and failoverGroup across v4/v5 projection", () => {
    const img = DiffusionProviderPluginSchema.parse({
      id: "muse-image",
      name: "Muse Image",
      kind: "openai_compatible_image",
      enabled: true,
      maxConcurrency: 5,
      failoverGroup: "muse-image",
    });
    const vid = VideoProviderPluginSchema.parse({
      id: "muse-video2",
      name: "Muse Video",
      kind: "http_api",
      enabled: true,
      maxConcurrency: 12,
      failoverGroup: "muse-video",
    });
    const cfg = PluginRegistryConfigSchema.parse({
      imageProviders: [img],
      videoProviders: [vid],
    });
    const unified = pluginRegistryToUnifiedResources(cfg);
    const roundTripped = unifiedResourcesToPluginRegistryConfig(unified);
    expect(roundTripped.imageProviders[0]?.maxConcurrency).toBe(5);
    expect(roundTripped.imageProviders[0]?.failoverGroup).toBe("muse-image");
    expect(roundTripped.videoProviders[0]?.maxConcurrency).toBe(12);
    expect(roundTripped.videoProviders[0]?.failoverGroup).toBe("muse-video");
  });
});

describe("video batchScheduler multi-provider pooling and failover", () => {
  it("runs up to 5 + 2 = 7 concurrent remote jobs across two providers", async () => {
    const activeByProv = new Map<string, number>([
      ["muse-video2", 0],
      ["muse-video2-b", 0],
    ]);
    const peakByProv = new Map<string, number>([
      ["muse-video2", 0],
      ["muse-video2-b", 0],
    ]);
    let globalPeak = 0;

    const items = Array.from({ length: 10 }, (_, i) => `shot-${i}`);
    const results = await runThreeStageDiffusionBatch({
      items,
      getItemKey: (k) => k,
      getDependsOnKey: () => undefined,
      maxConcurrency: 7,
      pollIntervalMs: 25,
      providerPool: {
        providers: [
          { id: "muse-video2", maxConcurrency: 5, isDefault: true },
          { id: "muse-video2-b", maxConcurrency: 2, isDefault: false },
        ],
      },
      async submit(item, { providerId }) {
        const pid = providerId!;
        const next = (activeByProv.get(pid) ?? 0) + 1;
        activeByProv.set(pid, next);
        peakByProv.set(pid, Math.max(peakByProv.get(pid) ?? 0, next));
        globalPeak = Math.max(
          globalPeak,
          (activeByProv.get("muse-video2") ?? 0) + (activeByProv.get("muse-video2-b") ?? 0),
        );
        return { providerJobId: `${pid}:${item}` };
      },
      async poll(_item, jobId) {
        const [pid] = jobId.split(":");
        activeByProv.set(pid!, Math.max(0, (activeByProv.get(pid!) ?? 1) - 1));
        return { status: "succeeded", result: jobId };
      },
      async finalize(_item, generated) {
        return generated.source === "poll" ? generated.result : "submit";
      },
    });

    expect(results.every((r) => r.ok)).toBe(true);
    expect(peakByProv.get("muse-video2")).toBe(5);
    expect(peakByProv.get("muse-video2-b")).toBe(2);
    expect(globalPeak).toBe(7);
  });

  it("strictly pins to primary while healthy, then fails over on HTTP 503 and on poll stall", async () => {
    const failovers: Array<{
      key: string;
      fromProviderId: string;
      toProviderId: string;
      stage: string;
    }> = [];
    const degraded: string[] = [];
    const requeued: string[] = [];
    const calls: string[] = [];

    const results = await runThreeStageDiffusionBatch({
      items: ["s1", "s2", "s3"],
      getItemKey: (k) => k,
      getDependsOnKey: () => undefined,
      maxConcurrency: 7,
      pollIntervalMs: 20,
      providerPool: {
        providers: [
          { id: "muse-video2", maxConcurrency: 5, isDefault: true },
          { id: "muse-video2-b", maxConcurrency: 2, isDefault: false },
        ],
        strictPrimaryId: "muse-video2",
        onFailover: (ev) => failovers.push(ev),
        onNodeDegraded: (id) => degraded.push(id),
        onBeforeRequeue: (item) => requeued.push(item),
      },
      async submit(item, { providerId }) {
        calls.push(`${item}@${providerId}`);
        if (item === "s1" && providerId === "muse-video2") {
          return { providerJobId: "muse-video2:s1" };
        }
        if (providerId === "muse-video2") {
          throw Object.assign(new Error("HTTP 503 Service Unavailable"), {
            details: { needsReconcile: false },
          });
        }
        return { providerJobId: `${providerId}:${item}` };
      },
      async poll(item, jobId) {
        if (item === "s1" && jobId.startsWith("muse-video2:")) {
          return { status: "failed", error: new Error("UPSTREAM_QUEUE_STALLED") };
        }
        return { status: "succeeded", result: jobId };
      },
      async finalize(_item, generated) {
        return generated.source === "poll" ? generated.result : "direct";
      },
    });

    const s1 = results.find((r) => r.key === "s1");
    expect(s1?.ok).toBe(false);
    expect(
      (s1 && !s1.ok ? (s1.error as { details?: { needsReconcile?: boolean } }) : undefined)?.details
        ?.needsReconcile,
    ).toBe(true);
    expect(results.filter((r) => r.key !== "s1").every((r) => r.ok)).toBe(true);
    expect(degraded).toEqual(["muse-video2"]);
    expect(
      failovers.every(
        (f) => f.fromProviderId === "muse-video2" && f.toProviderId === "muse-video2-b",
      ),
    ).toBe(true);
    expect(failovers.length).toBeGreaterThanOrEqual(2);
    expect(requeued).not.toContain("s1");
    expect(calls).not.toContain("s1@muse-video2-b");
    expect(calls.some((c) => c.endsWith("@muse-video2-b"))).toBe(true);
  });

  it("does not degrade provider or failover on validation errors", async () => {
    const degraded: string[] = [];
    const failovers: string[] = [];
    const results = await runThreeStageDiffusionBatch({
      items: ["bad-shot"],
      getItemKey: (k) => k,
      getDependsOnKey: () => undefined,
      maxConcurrency: 7,
      pollIntervalMs: 20,
      providerPool: {
        providers: [
          { id: "muse-video2", maxConcurrency: 5, isDefault: true },
          { id: "muse-video2-b", maxConcurrency: 2, isDefault: false },
        ],
        onNodeDegraded: (id) => degraded.push(id),
        onFailover: (ev) => failovers.push(ev.key),
      },
      async submit() {
        throw new Error("HTTP video provider requires durationSec >= 4s");
      },
      async poll() {
        return { status: "succeeded", result: "x" };
      },
      async finalize() {
        return "x";
      },
    });

    expect(results[0]?.ok).toBe(false);
    expect(degraded).toEqual([]);
    expect(failovers).toEqual([]);
  });
});

function writeImagePoolFixture(configPath: string): void {
  const registry: UnifiedResourceRegistryFileInput = {
    schemaVersion: 5,
    resources: [
      { id: "muse-image", name: "Muse #1", envPrefix: "TEST_MUSE1", maxConcurrency: 5 },
      { id: "muse-image-b", name: "Muse #2", envPrefix: "TEST_MUSE2", maxConcurrency: 2 },
    ].map(({ id, name, envPrefix, maxConcurrency }) => ({
      id,
      name,
      adapterId: "openai_compat_http_image",
      enabled: true,
      isDefault: id === "muse-image",
      tags: ["category:image_provider", "capability:t2i", "domain:image", "transport:http_api"],
      binding: {
        kind: "http_api",
        baseUrlEnv: `${envPrefix}_BASE_URL`,
        apiKeyEnv: `${envPrefix}_API_KEY`,
      },
      config: {
        kind: "openai_compatible_image",
        defaultModel: "muse/muse-image-2.0",
        maxConcurrency,
        failoverGroup: "muse-image",
      },
    })),
  };
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(registry));
}

describe("image MCP batch_generate dual-node pooling and failover", () => {
  it("pools 5 + 2 = 7 concurrent requests and fails over with report when node #1 crashes", async () => {
    const srvA = await startMockImageServer({ delayMs: 80 });
    const srvB = await startMockImageServer({ delayMs: 80 });
    const dataRoot = makeTempDir("af-img-data-");
    const projectDir = makeTempDir("af-img-proj-");
    const repoRoot = makeTempDir("af-img-repo-");
    const configPath = path.join(repoRoot, "resources/registry/agentforge.resources.json");

    process.env.TEST_MUSE1_BASE_URL = srvA.baseUrl;
    process.env.TEST_MUSE1_API_KEY = "test-key-1";
    process.env.TEST_MUSE2_BASE_URL = srvB.baseUrl;
    process.env.TEST_MUSE2_API_KEY = "test-key-2";

    writeImagePoolFixture(configPath);

    const imgServer = createImageHandlers({ repoRoot, dataRoot, configPath });
    try {
      const created = (await imgServer.handlers.image_project({
        action: "create",
        projectDir,
        title: "Dual Muse Test",
      })) as { data: { projectId: string } };
      const projectId = created.data.projectId;

      // 1) Normal auto-pooled batch: fills 5 on #1 + 2 on #2 = 7 simultaneously.
      const batchOk = (await imgServer.handlers.image_generate({
        action: "batch_generate",
        projectId,
        useCache: false,
        items: Array.from({ length: 7 }, (_, i) => ({
          prompt: `Test frame ${i}`,
          width: 1024,
          height: 1024,
          assetId: `ok_${i}`,
        })),
      })) as {
        data: {
          completed: number;
          failed: number;
          concurrency: number;
          providerPool?: Array<{ providerId: string; succeeded: number; maxConcurrency: number }>;
          failovers?: unknown[];
        };
      };
      expect(batchOk.data.completed).toBe(7);
      expect(batchOk.data.failed).toBe(0);
      expect(batchOk.data.concurrency).toBe(7);
      expect(srvA.getPeak()).toBe(5);
      expect(srvB.getPeak()).toBe(2);
      expect(batchOk.data.failovers).toEqual([]);

      // 2) Strict pin to healthy node #1 hits ONLY node #1.
      srvA.resetStats();
      srvB.resetStats();
      const pinned = (await imgServer.handlers.image_generate({
        action: "batch_generate",
        projectId,
        providerId: "muse-image",
        useCache: false,
        items: [
          { prompt: "Pinned A", width: 1024, height: 1024, assetId: "pin_0" },
          { prompt: "Pinned B", width: 1024, height: 1024, assetId: "pin_1" },
        ],
      })) as { data: { completed: number; concurrency: number } };
      expect(pinned.data.completed).toBe(2);
      expect(pinned.data.concurrency).toBe(5);
      expect(srvA.getHits()).toBe(2);
      expect(srvB.getHits()).toBe(0);
    } finally {
      imgServer.close();
      delete process.env.TEST_MUSE1_BASE_URL;
      delete process.env.TEST_MUSE1_API_KEY;
      delete process.env.TEST_MUSE2_BASE_URL;
      delete process.env.TEST_MUSE2_API_KEY;
    }
  });

  it("fails over image batch to node #2 and emits failoverReport when node #1 returns HTTP 503", async () => {
    const srvA = await startMockImageServer({ delayMs: 20, failStatus: 503 });
    const srvB = await startMockImageServer({ delayMs: 20 });
    const dataRoot = makeTempDir("af-img-fail-data-");
    const projectDir = makeTempDir("af-img-fail-proj-");
    const repoRoot = makeTempDir("af-img-fail-repo-");
    const configPath = path.join(repoRoot, "resources/registry/agentforge.resources.json");

    process.env.TEST_MUSE1_BASE_URL = srvA.baseUrl;
    process.env.TEST_MUSE1_API_KEY = "test-key-1";
    process.env.TEST_MUSE2_BASE_URL = srvB.baseUrl;
    process.env.TEST_MUSE2_API_KEY = "test-key-2";

    writeImagePoolFixture(configPath);

    const imgServer = createImageHandlers({ repoRoot, dataRoot, configPath });
    try {
      const created = (await imgServer.handlers.image_project({
        action: "create",
        projectDir,
        title: "Failover Test",
      })) as { data: { projectId: string } };
      const batch = (await imgServer.handlers.image_generate({
        action: "batch_generate",
        projectId: created.data.projectId,
        providerId: "muse-image",
        useCache: false,
        items: [
          { prompt: "Recover 1", width: 1024, height: 1024, assetId: "rec_0" },
          { prompt: "Recover 2", width: 1024, height: 1024, assetId: "rec_1" },
          { prompt: "Recover 3", width: 1024, height: 1024, assetId: "rec_2" },
        ],
      })) as {
        data: {
          completed: number;
          failed: number;
          degradedProviders?: Array<{ providerId: string; reason: string }>;
          failovers?: Array<{ fromProviderId: string; toProviderId: string }>;
          failoverReport?: string;
        };
      };
      expect(batch.data.completed).toBe(3);
      expect(batch.data.failed).toBe(0);
      expect(batch.data.degradedProviders?.[0]?.providerId).toBe("muse-image");
      expect(batch.data.failovers?.length).toBeGreaterThanOrEqual(1);
      expect(batch.data.failovers?.every((f) => f.toProviderId === "muse-image-b")).toBe(true);
      expect(batch.data.failoverReport).toContain("muse-image");
      expect(batch.data.failoverReport).toContain("muse-image-b");
    } finally {
      imgServer.close();
      delete process.env.TEST_MUSE1_BASE_URL;
      delete process.env.TEST_MUSE1_API_KEY;
      delete process.env.TEST_MUSE2_BASE_URL;
      delete process.env.TEST_MUSE2_API_KEY;
    }
  });
});
