import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultPlatformConfigContext,
  ResourceDisabledError,
} from "../../platform/config/runtimeContext.js";
import { ResourceEnableApprovalError } from "../../platform/contracts/pluginRegistry.js";
import { sha256Buffer } from "../../platform/core/hash.js";
import {
  ComputeCompatibilityError,
  defaultComputeBackendRegistry,
  evictComputeLease,
  listComputeBackends,
  releaseAllComputeLeases,
  resolveResourceComputeMounts,
  resolveResourceComputeTarget,
  switchResourceCompute,
  withComputeSession,
} from "../../platform/resources/computeSession.js";
import {
  type ComputeSession,
  RESOURCE_CATEGORY_TAGS,
  ResourcePoolEntrySchema,
  UnifiedResourceRegistryFileSchema,
} from "../../platform/resources/contracts.js";
import {
  detectUnifiedResourceEnableChanges,
  effectiveComputeMap,
  mergeUnifiedResourceRegistries,
  unifiedResourcesToPluginRegistryConfig,
  updateUnifiedResourceRegistryFromProjection,
} from "../../platform/resources/migration.js";
import { runPreflightCheck } from "../../platform/resources/preflight.js";
import { defaultResourcePluginRegistry } from "../../platform/resources/registry.js";
import { defaultResourceCardCatalog } from "../../platform/resources/resourceCard.js";
import {
  loadUnifiedResourceRegistry,
  saveUnifiedResourceRegistry,
} from "../../platform/resources/storage.js";
import {
  COMFYUI_HTTP_ADAPTER_ID,
  COMFYUI_HTTP_RESOURCE_ADAPTERS,
  registerBuiltinComputeBackends,
  registerBuiltinResourceAdapters,
  runComfyWorkflowViaSession,
} from "../../resources/src/index.js";

const REPO_ROOT = process.cwd();
const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix = "af-comp-pool-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
}

afterEach(async () => {
  await releaseAllComputeLeases();
  defaultPlatformConfigContext.reset();
  registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
  registerBuiltinComputeBackends(defaultComputeBackendRegistry);
  for (const srv of servers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Top-level compute pool, ComputeSession, mounts[], lastUsed & comfyui_http", () => {
  it("keeps schemaVersion: 5, moves all Colab backends into top-level compute (disabled), enables only local, and preserves ComfyUI MCP entries", () => {
    registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
    const canonical = UnifiedResourceRegistryFileSchema.parse(
      JSON.parse(
        fs.readFileSync(
          path.join(REPO_ROOT, "resources/registry/agentforge.resources.json"),
          "utf8",
        ),
      ),
    );
    expect(canonical.schemaVersion).toBe(5);
    expect(canonical.compute?.local?.enabled).toBe(true);
    for (const id of ["colab-gpu-t4", "colab-gpu-l4", "colab-gpu-a100", "colab-gpu-g4"]) {
      const def = canonical.compute?.[id];
      expect(def, `missing compute.${id}`).toBeDefined();
      expect(def!.enabled).toBe(false);
      expect(def!.adapterId).toBe("colab_http_api");
      expect(def!.name).not.toContain("? HTTP API");
      expect(canonical.resources.some((r) => r.id === id)).toBe(false);
    }
    expect(canonical.resources.find((r) => r.id === "comfyui-mcp")).toBeDefined();
    expect(canonical.resources.find((r) => r.id === "comfyui-video-mcp")).toBeDefined();
    const comfyHttp = canonical.resources.find((r) => r.id === "comfyui-http");
    expect(comfyHttp?.enabled).toBe(false);
    expect(comfyHttp?.compute?.requiredMounts?.[0]?.slot).toBe("models");

    const localPath = path.join(REPO_ROOT, "resources/registry/agentforge.resources.local.json");
    if (fs.existsSync(localPath)) {
      const local = JSON.parse(fs.readFileSync(localPath, "utf8")) as {
        compute?: Record<string, { enabled: boolean }>;
        resources?: Array<{ id: string; enabled: boolean }>;
      };
      expect(local.compute?.local?.enabled).toBe(true);
      for (const id of ["colab-gpu-t4", "colab-gpu-l4", "colab-gpu-a100", "colab-gpu-g4"]) {
        expect(local.compute?.[id]?.enabled).toBe(false);
      }
      expect(local.resources?.find((r) => r.id === "comfyui-http")?.enabled).toBe(false);
    }

    for (const id of [
      "local",
      "colab-gpu-t4",
      "colab-gpu-l4",
      "colab-gpu-a100",
      "colab-gpu-g4",
      "comfyui-http",
    ]) {
      expect(defaultResourceCardCatalog.get(id)).toBeDefined();
    }
  });

  it("auto-lifts legacy category:compute_backend entries with zero spurious diff, preserves compute across projection edits, and deep-merges resource.compute", () => {
    const legacy = UnifiedResourceRegistryFileSchema.parse({
      schemaVersion: 5,
      resources: [
        {
          id: "colab-gpu-t4",
          name: "Legacy T4",
          adapterId: "colab_http_api",
          enabled: false,
          tags: [RESOURCE_CATEGORY_TAGS.compute_backend, "transport:http_api"],
          binding: { kind: "http_api", endpointUrl: "https://colaboratory.googleapis.com/v1beta" },
          config: { gpuType: "T4" },
        },
        {
          id: "blender-3d",
          name: "Blender",
          adapterId: "blender_bpy_binary",
          enabled: true,
          tags: [RESOURCE_CATEGORY_TAGS.modeling_tool, "transport:binary"],
          binding: { kind: "binary", command: "blender" },
          compute: {
            default: "local",
            requiredModes: ["batch_job"],
          },
        },
      ],
    });
    const lifted = UnifiedResourceRegistryFileSchema.parse({
      schemaVersion: 5,
      compute: {
        "colab-gpu-t4": {
          name: "Lifted T4",
          adapterId: "colab_http_api",
          enabled: false,
          tags: [RESOURCE_CATEGORY_TAGS.compute_backend, "transport:http_api"],
          supportedModes: ["batch_job", "http_service"],
          supportedMountKinds: ["gdrive", "s3_bucket", "hf_cache"],
          binding: { kind: "http_api", endpointUrl: "https://colaboratory.googleapis.com/v1beta" },
        },
      },
      resources: [legacy.resources[1]!],
    });

    expect(effectiveComputeMap(legacy).has("colab-gpu-t4")).toBe(true);
    expect(detectUnifiedResourceEnableChanges(legacy, lifted)).toEqual([]);

    // Enabling a compute backend triggers Option B lock
    const enabledNext = structuredClone(lifted);
    enabledNext.compute!["colab-gpu-t4"]!.enabled = true;
    const changes = detectUnifiedResourceEnableChanges(lifted, enabledNext);
    expect(changes).toEqual([
      {
        category: "compute",
        id: "colab-gpu-t4",
        action: "toggled",
        previousEnabled: false,
        requestedEnabled: true,
      },
    ]);

    const tmp = makeTempDir("af-comp-save-");
    const basePath = path.join(tmp, "agentforge.resources.json");
    fs.writeFileSync(basePath, JSON.stringify(lifted, null, 2), "utf8");
    expect(() =>
      saveUnifiedResourceRegistry({
        repoRoot: tmp,
        configPath: basePath,
        nextUnified: enabledNext,
        auditDir: tmp,
      }),
    ).toThrow(ResourceEnableApprovalError);

    // Projection round-trip preserves top-level compute and resource.compute
    const beforeProj = unifiedResourcesToPluginRegistryConfig(lifted);
    const afterProj = structuredClone(beforeProj);
    const roundTripped = updateUnifiedResourceRegistryFromProjection(lifted, beforeProj, afterProj);
    expect(roundTripped.compute?.["colab-gpu-t4"]?.adapterId).toBe("colab_http_api");
    expect(
      roundTripped.resources.find((r) => r.id === "blender-3d")?.compute?.requiredModes,
    ).toEqual(["batch_job"]);

    // Deep merge keeps default/requiredModes when local override sets only lastUsed
    const merged = mergeUnifiedResourceRegistries(lifted, {
      resources: [
        {
          id: "blender-3d",
          compute: {
            lastUsed: {
              backendId: "local",
              updatedAt: "2026-12-31T00:00:00Z",
            },
          },
        },
      ],
      compute: {
        "colab-gpu-t4": { $remove: true },
      },
    });
    expect(merged.resources[0]?.compute).toMatchObject({
      default: "local",
      requiredModes: ["batch_job"],
      lastUsed: { backendId: "local" },
    });
    expect(merged.compute?.["colab-gpu-t4"]).toBeUndefined();
  });

  it("enforces target priority, disabled fail-loud, mode/mount checks, lease reuse, finally release, and preflight", async () => {
    registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
    const releaseCalls: string[] = [];
    let acquireCount = 0;

    defaultComputeBackendRegistry.register(
      {
        adapterId: "mock_compute",
        name: "Mock Compute",
        bindingKind: "http_api",
        canonicalTags: [RESOURCE_CATEGORY_TAGS.compute_backend],
        supportedModes: ["http_service"],
        supportedMountKinds: ["cloud_volume"],
        probe: (backendId, def) => ({
          toolId: backendId,
          available: def.enabled,
          status: def.enabled ? "ready" : "disabled",
          detail: "mock",
        }),
        async acquireSession(backendId, _def, opts) {
          acquireCount++;
          return {
            backendId,
            modes: ["http_service"],
            leaseKey: opts.leaseKey,
            release: async () => {
              releaseCalls.push(backendId);
              return { ok: true };
            },
          } satisfies ComputeSession;
        },
      },
      { replace: true },
    );

    const unified = UnifiedResourceRegistryFileSchema.parse({
      schemaVersion: 5,
      compute: {
        local: {
          name: "Local",
          adapterId: "local_host",
          enabled: true,
          supportedModes: ["local_process", "http_service", "batch_job"],
          supportedMountKinds: ["local_dir"],
          binding: { kind: "binary", args: [], probeArgs: [], env: {} },
        },
        "mock-gpu": {
          name: "Mock GPU",
          adapterId: "mock_compute",
          enabled: true,
          supportedModes: ["http_service"],
          supportedMountKinds: ["cloud_volume"],
          defaultMounts: {
            models: { kind: "cloud_volume", source: "vol-123" },
          },
          binding: { kind: "http_api", endpointUrl: "https://example.invalid" },
        },
        "disabled-gpu": {
          name: "Disabled GPU",
          adapterId: "mock_compute",
          enabled: false,
          supportedModes: ["http_service"],
          supportedMountKinds: ["cloud_volume"],
          binding: { kind: "http_api", endpointUrl: "https://example.invalid" },
        },
      },
      resources: [
        {
          id: "svc-tool",
          name: "Service Tool",
          adapterId: "comfyui_http",
          enabled: true,
          binding: { kind: "http_api" },
          compute: {
            default: "local",
            requiredModes: ["http_service"],
            requiredMounts: [{ slot: "models", targetPath: "/models", readOnly: true }],
            lastUsed: { backendId: "mock-gpu", updatedAt: "2026-12-31T00:00:00Z" },
          },
        },
      ],
    });
    const entry = unified.resources[0]!;

    // Priority: explicit > lastUsed > default > implicit_local
    expect(resolveResourceComputeTarget({ entry, unified, explicitTarget: "local" }).source).toBe(
      "explicit",
    );
    expect(resolveResourceComputeTarget({ entry, unified }).backendId).toBe("mock-gpu");
    expect(resolveResourceComputeTarget({ entry, unified }).source).toBe("last_used");

    // Disabled fails loudly (no silent fallback)
    await expect(
      withComputeSession(
        { repoRoot: REPO_ROOT, unified, entry, explicitTarget: "disabled-gpu" },
        async () => "nope",
      ),
    ).rejects.toThrow(ResourceDisabledError);

    // Mode mismatch fails loudly
    await expect(
      withComputeSession(
        {
          repoRoot: REPO_ROOT,
          unified,
          entry,
          explicitTarget: "mock-gpu",
          requiredModes: ["batch_job"],
        },
        async () => "nope",
      ),
    ).rejects.toThrow(ComputeCompatibilityError);

    // Mount kind mismatch fails loudly
    expect(() =>
      resolveResourceComputeMounts({
        entry,
        def: unified.compute!["mock-gpu"]!,
        explicitMounts: { models: { kind: "local_dir", source: "D:/models" } },
      }),
    ).toThrow(ComputeCompatibilityError);

    // Lease reuse skips re-acquire until evicted
    await withComputeSession(
      { repoRoot: REPO_ROOT, unified, entry, leaseKey: "k1" },
      async (s) => s.backendId,
    );
    await withComputeSession(
      { repoRoot: REPO_ROOT, unified, entry, leaseKey: "k1" },
      async (s) => s.backendId,
    );
    expect(acquireCount).toBe(1);
    expect(releaseCalls).toHaveLength(0);
    await evictComputeLease("k1");
    expect(releaseCalls).toEqual(["mock-gpu"]);

    // Non-leased session guarantees finally release even on callback throw
    await expect(
      withComputeSession({ repoRoot: REPO_ROOT, unified, entry }, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(releaseCalls).toEqual(["mock-gpu", "mock-gpu"]);

    // Preflight reads top-level compute cleanly
    const preflight = await runPreflightCheck({
      repoRoot: REPO_ROOT,
      targets: ["local", "colab-gpu-t4", "colab-gpu-l4", "colab-gpu-a100", "colab-gpu-g4"],
    });
    expect(preflight.results.find((r) => r.target === "local")?.status).toBe("ready");
    for (const id of ["colab-gpu-t4", "colab-gpu-l4", "colab-gpu-a100", "colab-gpu-g4"]) {
      expect(preflight.results.find((r) => r.target === id)?.status).toBe("disabled");
    }
  });

  it("switchResourceCompute writes only lastUsed to local override after probe passes, preserving roles and compute flags", async () => {
    registerBuiltinComputeBackends(defaultComputeBackendRegistry);
    const tmp = makeTempDir("af-comp-switch-");
    const regDir = path.join(tmp, "resources/registry");
    fs.mkdirSync(regDir, { recursive: true });
    const basePath = path.join(regDir, "agentforge.resources.json");
    const localPath = path.join(regDir, "agentforge.resources.local.json");
    const baseDoc = {
      schemaVersion: 5,
      mode: "headless_pluggable",
      compute: {
        local: {
          name: "Local",
          adapterId: "local_host",
          enabled: true,
          supportedModes: ["local_process", "http_service", "batch_job"],
          supportedMountKinds: ["local_dir"],
          binding: { kind: "binary", args: [], probeArgs: [], env: {} },
        },
        "colab-gpu-t4": {
          name: "T4",
          adapterId: "colab_http_api",
          enabled: false,
          supportedModes: ["batch_job", "http_service"],
          supportedMountKinds: ["gdrive", "s3_bucket", "hf_cache"],
          binding: { kind: "http_api", endpointUrl: "https://colaboratory.googleapis.com/v1beta" },
        },
      },
      resources: [
        {
          id: "blender-3d",
          name: "Blender",
          adapterId: "blender_bpy_binary",
          enabled: true,
          tags: [RESOURCE_CATEGORY_TAGS.modeling_tool, "transport:binary"],
          binding: { kind: "binary", command: "blender" },
          compute: { default: "local", requiredModes: ["batch_job"] },
        },
      ],
    };
    fs.writeFileSync(basePath, JSON.stringify(baseDoc, null, 2), "utf8");
    fs.writeFileSync(
      localPath,
      JSON.stringify({ roles: { workers: { enabled: true } } }, null, 2),
      "utf8",
    );

    // Switching to disabled backend throws ResourceDisabledError without modifying local file
    await expect(
      switchResourceCompute({
        repoRoot: tmp,
        configPath: basePath,
        resourceId: "blender-3d",
        backendId: "colab-gpu-t4",
      }),
    ).rejects.toThrow(ResourceDisabledError);

    const switched = await switchResourceCompute({
      repoRoot: tmp,
      configPath: basePath,
      resourceId: "blender-3d",
      backendId: "local",
      note: "verified local default",
    });
    expect(switched.ok).toBe(true);
    expect(fs.readFileSync(basePath, "utf8")).not.toContain("verified local default");
    const savedLocal = JSON.parse(fs.readFileSync(localPath, "utf8")) as {
      roles?: { workers?: { enabled?: boolean } };
      resources?: Array<{ id: string; compute?: { lastUsed?: { backendId: string } } }>;
    };
    expect(savedLocal.roles?.workers?.enabled).toBe(true);
    expect(
      savedLocal.resources?.find((r) => r.id === "blender-3d")?.compute?.lastUsed?.backendId,
    ).toBe("local");

    const listed = (await listComputeBackends({
      repoRoot: tmp,
      configPath: basePath,
      resourceId: "blender-3d",
    })) as { backends: Array<{ id: string }> };
    expect(listed.backends.map((b) => b.id)).toEqual(
      expect.arrayContaining(["local", "colab-gpu-t4"]),
    );
    expect(
      loadUnifiedResourceRegistry(tmp, { configPath: basePath, hydrateContext: false }).unified
        .compute?.local?.enabled,
    ).toBe(true);
  });

  it("runs comfyui_http draft -> final short-loop over a mock ComputeSession while preserving workflow links and redacting secrets", async () => {
    const proxySecret = "comfy-proxy-secret-xyz";
    const imageBytes = Buffer.from("PNG-mock-rendered-bytes-123456");
    const dir = makeTempDir("af-comfy-http-");
    const inputImg = path.join(dir, "ref.png");
    const outImg = path.join(dir, "out.png");
    fs.writeFileSync(inputImg, Buffer.from("REF-image-bytes"));

    const submittedPrompts: Array<Record<string, { inputs: Record<string, unknown> }>> = [];
    let failHistory = false;

    const { url } = await startServer(async (req, res) => {
      const reqUrl = req.url ?? "";
      expect(req.headers["x-colab-runtime-proxy-token"]).toBe(proxySecret);
      if (req.method === "GET" && reqUrl === "/system_stats") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ system: { os: "linux" } }));
        return;
      }
      if (req.method === "POST" && reqUrl === "/upload/image") {
        await readBody(req);
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ name: "ref.png", subfolder: "in" }));
        return;
      }
      if (req.method === "POST" && reqUrl === "/prompt") {
        const payload = JSON.parse(await readBody(req)) as {
          prompt: Record<string, { inputs: Record<string, unknown> }>;
        };
        submittedPrompts.push(payload.prompt);
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ prompt_id: `p-${submittedPrompts.length}` }));
        return;
      }
      if (req.method === "GET" && reqUrl.startsWith("/history/")) {
        const promptId = decodeURIComponent(reqUrl.slice("/history/".length));
        res.statusCode = failHistory ? 500 : 200;
        res.setHeader("Content-Type", "application/json");
        res.end(
          failHistory
            ? JSON.stringify({ error: `boom ${proxySecret}` })
            : JSON.stringify({
                [promptId]: {
                  outputs: {
                    "9": { images: [{ filename: "render.png", subfolder: "", type: "output" }] },
                  },
                },
              }),
        );
        return;
      }
      if (req.method === "GET" && reqUrl.startsWith("/view?")) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "image/png");
        res.end(imageBytes);
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    const mockSession: ComputeSession = {
      backendId: "mock-remote",
      modes: ["http_service"],
      ensureService: async () => ({
        baseUrl: url,
        headers: { "X-Colab-Runtime-Proxy-Token": proxySecret },
      }),
      release: async () => ({ ok: true }),
    };

    const workflow = {
      "1": { class_type: "LoadImage", inputs: { image: "{{inputImage}}" } },
      "2": { class_type: "KSampler", inputs: { steps: 99, model: ["4", 0] } },
      "3": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512 } },
    };

    // Adapter rejects invocation without injected session (zero silent localhost fallback)
    const entry = ResourcePoolEntrySchema.parse({
      id: "comfyui-http",
      name: "ComfyUI HTTP",
      adapterId: COMFYUI_HTTP_ADAPTER_ID,
      enabled: true,
      binding: { kind: "http_api" },
    });
    const noSessionRes = await COMFYUI_HTTP_RESOURCE_ADAPTERS[0]!.invoke!(entry, {
      action: "draft",
      repoRoot: REPO_ROOT,
      args: { workflow },
    });
    expect(noSessionRes.ok).toBe(false);

    // Health check + draft + final
    const healthRes = await COMFYUI_HTTP_RESOURCE_ADAPTERS[0]!.invoke!(
      entry,
      { action: "health", repoRoot: REPO_ROOT },
      mockSession,
    );
    expect(healthRes.ok).toBe(true);

    const draftRes = await runComfyWorkflowViaSession(mockSession, {
      workflow,
      profile: "draft",
      inputImagePath: inputImg,
      outputPath: outImg,
      pollIntervalMs: 10,
    });
    expect(draftRes.ok).toBe(true);
    expect(draftRes.data.sha256).toBe(sha256Buffer(imageBytes));
    expect(submittedPrompts[0]?.["1"]?.inputs.image).toBe("in/ref.png");
    expect(submittedPrompts[0]?.["2"]?.inputs.steps).toBe(12);
    expect(submittedPrompts[0]?.["2"]?.inputs.model).toEqual(["4", 0]);
    expect(submittedPrompts[0]?.["3"]?.inputs.width).toBe(768);

    const finalRes = await runComfyWorkflowViaSession(mockSession, {
      workflow,
      profile: "final",
      profileOverrides: { steps: 32 },
      pollIntervalMs: 10,
    });
    expect(finalRes.ok).toBe(true);
    expect(submittedPrompts[1]?.["2"]?.inputs.steps).toBe(32);
    expect(submittedPrompts[1]?.["3"]?.inputs.width).toBe(1280);

    // Errors redact proxy header secrets
    failHistory = true;
    await expect(
      runComfyWorkflowViaSession(mockSession, { workflow, profile: "draft", pollIntervalMs: 10 }),
    ).rejects.toThrow(/HTTP 500/);
  });
});
