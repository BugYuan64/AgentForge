import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IMAGE_DOMAIN_RESOURCES } from "../../domains/image/src/resourceSubscription.js";
import { MODELING_DOMAIN_RESOURCES } from "../../domains/modeling/src/resourceSubscription.js";
import { renderSequenceViaDriver } from "../../domains/modeling/src/shared/modelingService.js";
import { VIDEO_DOMAIN_RESOURCES } from "../../domains/video/src/resourceSubscription.js";
import {
  defaultPlatformConfigContext,
  ResourceDisabledError,
} from "../../platform/config/runtimeContext.js";
import { sha256Buffer } from "../../platform/core/hash.js";
import { COLAB_COMPUTE_DRIVER_ID } from "../../platform/drivers/colabComputeDriver.js";
import {
  defaultComputeBackendRegistry,
  defaultResourcePluginRegistry,
  effectiveComputeMap,
  loadUnifiedResourceRegistry,
  RESOURCE_CATEGORY_TAGS,
  ResourcePluginRegistry,
  ResourcePoolEntrySchema,
  runPreflightCheck,
} from "../../platform/resources/index.js";
import {
  buildCardInputFromUnifiedEntry,
  buildResourceCardDetail,
  defaultResourceCardCatalog,
} from "../../platform/resources/resourceCard.js";
import {
  COMPUTE_RESOURCE_ADAPTERS,
  registerBuiltinResourceAdapters,
} from "../../resources/src/index.js";

const REPO_ROOT = process.cwd();
const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix = "af-colab-"): string {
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

function makeColabEntry(overrides: {
  id?: string;
  enabled?: boolean;
  endpointUrl?: string;
  tags?: string[];
  config?: Record<string, unknown>;
}) {
  return ResourcePoolEntrySchema.parse({
    id: overrides.id ?? "colab-gpu-t4",
    name: "Google Colab GPU (T4 · HTTP API)",
    adapterId: "colab_http_api",
    enabled: overrides.enabled ?? false,
    tags: overrides.tags ?? [
      RESOURCE_CATEGORY_TAGS.compute_backend,
      "transport:http_api",
      "capability:remote_gpu",
      "capability:gpu_t4",
      "domain:modeling",
      "domain:video",
      "governance:requires_oauth",
    ],
    binding: {
      kind: "http_api",
      endpointUrl: overrides.endpointUrl ?? "https://colaboratory.googleapis.com/v1beta",
      baseUrlEnv: "COLAB_API_BASE_URL",
      apiKeyEnv: "COLAB_ACCESS_TOKEN",
      env: {},
      passEnv: ["COLAB_API_BASE_URL", "COLAB_ACCESS_TOKEN"],
    },
    config: {
      provider: "google_colab",
      gpuType: "T4",
      runtimeSpec: "gpu-t4",
      maxRuntimeSec: 3600,
      idleShutdownSec: 300,
      ...overrides.config,
    },
  });
}

afterEach(async () => {
  defaultPlatformConfigContext.reset();
  registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
  for (const srv of servers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Google Colab HTTP API compute backend (Layer-2A + Layer-2B)", () => {
  it("keeps colab-gpu-t4 and colab-gpu-a100 disabled by default in top-level compute for both canonical and local registries", () => {
    const canonical = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "resources/registry/agentforge.resources.json"), "utf8"),
    ) as {
      schemaVersion: number;
      compute?: Record<
        string,
        {
          enabled: boolean;
          adapterId: string;
          binding: { kind: string };
        }
      >;
      resources: Array<{ id: string }>;
    };
    expect(canonical.schemaVersion).toBe(5);
    expect(canonical.compute?.local?.enabled).toBe(true);
    for (const id of ["colab-gpu-t4", "colab-gpu-l4", "colab-gpu-a100", "colab-gpu-g4"]) {
      const def = canonical.compute?.[id];
      expect(def).toBeDefined();
      expect(def!.enabled).toBe(false);
      expect(def!.adapterId).toBe("colab_http_api");
      expect(def!.binding.kind).toBe("http_api");
      expect(canonical.resources.some((r) => r.id === id)).toBe(false);
    }

    const localPath = path.join(REPO_ROOT, "resources/registry/agentforge.resources.local.json");
    if (fs.existsSync(localPath)) {
      const local = JSON.parse(fs.readFileSync(localPath, "utf8")) as {
        compute?: Record<string, { enabled: boolean }>;
      };
      expect(local.compute?.local?.enabled).toBe(true);
      for (const id of ["colab-gpu-t4", "colab-gpu-l4", "colab-gpu-a100", "colab-gpu-g4"]) {
        const def = local.compute?.[id];
        expect(def).toBeDefined();
        expect(def!.enabled).toBe(false);
      }
    }
  });

  it("enforces adapter canonicalTags authority and validates config against plaintext secrets & bad timeouts", () => {
    const registry = new ResourcePluginRegistry();
    registerBuiltinResourceAdapters(registry);

    const spoofed = makeColabEntry({
      tags: ["category:game_tool", "transport:cli_agent", "domain:modeling", "capability:gpu_t4"],
    });
    const effective = registry.resolveEffectiveTags(spoofed);
    expect(effective).toContain(RESOURCE_CATEGORY_TAGS.compute_backend);
    expect(effective).toContain("transport:http_api");
    expect(effective).toContain("capability:remote_gpu");
    expect(effective).toContain("governance:requires_oauth");
    expect(effective).not.toContain("category:game_tool");
    expect(effective).not.toContain("transport:cli_agent");

    const adapter = COMPUTE_RESOURCE_ADAPTERS.find((a) => a.adapterId === "colab_http_api")!;
    expect(adapter.validateConfig).toBeDefined();
    expect(() =>
      adapter.validateConfig!({ maxRuntimeSec: 3600, idleShutdownSec: 300 }),
    ).not.toThrow();
    expect(() => adapter.validateConfig!({ apiKeyEnv: "COLAB_ACCESS_TOKEN" })).not.toThrow();
    for (const badKey of ["token", "accessToken", "apiKey", "secret", "password", "credential"]) {
      expect(() => adapter.validateConfig!({ [badKey]: "ya29.fake-secret-value" })).toThrow(
        /environment variable/i,
      );
    }
    expect(() => adapter.validateConfig!({ maxRuntimeSec: 30 })).toThrow(/maxRuntimeSec/);
    expect(() => adapter.validateConfig!({ maxRuntimeSec: 99999 })).toThrow(/maxRuntimeSec/);
    expect(() => adapter.validateConfig!({ idleShutdownSec: 10 })).toThrow(/idleShutdownSec/);
    expect(() => adapter.validateConfig!({ idleShutdownSec: 9999 })).toThrow(/idleShutdownSec/);
  });

  it("exposes top-level compute Colab entries with domain tags and Resource Card catalog", () => {
    registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
    const { unified } = loadUnifiedResourceRegistry(REPO_ROOT, { hydrateContext: false });
    const computeMap = effectiveComputeMap(unified);

    const matchingDomain = (sub: typeof MODELING_DOMAIN_RESOURCES) =>
      [...computeMap.entries()]
        .filter(([id, def]) => {
          const tags = new Set(defaultComputeBackendRegistry.resolveEffectiveTags(id, def));
          return sub.selectors.some((selector) => {
            const allOk = (selector.allTags ?? []).every((t) => tags.has(t));
            const anyOk = !selector.anyTags?.length || selector.anyTags.some((t) => tags.has(t));
            return allOk && anyOk;
          });
        })
        .map(([id]) => id);

    expect(matchingDomain(MODELING_DOMAIN_RESOURCES)).toEqual(
      expect.arrayContaining(["colab-gpu-t4", "colab-gpu-l4", "colab-gpu-a100", "colab-gpu-g4"]),
    );
    expect(matchingDomain(VIDEO_DOMAIN_RESOURCES)).toEqual(
      expect.arrayContaining(["colab-gpu-t4", "colab-gpu-l4", "colab-gpu-a100", "colab-gpu-g4"]),
    );
    const imageIds = matchingDomain(IMAGE_DOMAIN_RESOURCES);
    expect(imageIds).toEqual(
      expect.arrayContaining(["colab-gpu-l4", "colab-gpu-a100", "colab-gpu-g4"]),
    );
    expect(imageIds).not.toContain("colab-gpu-t4");

    for (const id of ["colab-gpu-t4", "colab-gpu-a100"]) {
      expect(defaultResourceCardCatalog.get(id)?.category).toBe("compute_backend");
      const def = computeMap.get(id)!;
      const entry = ResourcePoolEntrySchema.parse({
        id,
        name: def.name,
        adapterId: def.adapterId,
        enabled: def.enabled,
        tags: def.tags,
        binding: def.binding,
        config: def.config,
        notes: def.notes,
      });
      const card = buildResourceCardDetail(
        buildCardInputFromUnifiedEntry(
          entry,
          defaultComputeBackendRegistry.resolveEffectiveTags(id, def),
        ),
      );
      expect(card.category).toBe("compute_backend");
      expect(card.enabled).toBe(false);
      expect(card.setupHint).toBeTruthy();
      expect(card.linkedSkills.some((s) => s.skillId === "3d-blender-modeling")).toBe(true);
    }
  });

  it("short-circuits disabled probe, preflight, and remote renderSequenceViaDriver with zero network calls", async () => {
    registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
    let hits = 0;
    const { url } = await startServer((_req, res) => {
      hits++;
      res.statusCode = 200;
      res.end("{}");
    });

    const disabledEntry = makeColabEntry({ enabled: false, endpointUrl: url });
    const probeDisabled = await defaultResourcePluginRegistry.probeEntry(
      disabledEntry,
      [disabledEntry],
      { repoRoot: REPO_ROOT, timeoutMs: 3000, env: { COLAB_ACCESS_TOKEN: "tok-123" } },
    );
    expect(probeDisabled.status).toBe("disabled");
    expect(probeDisabled.available).toBe(false);
    expect(hits).toBe(0);

    const preflight = await runPreflightCheck({
      repoRoot: REPO_ROOT,
      targets: ["colab-gpu-t4", "colab-gpu-a100"],
    });
    expect(preflight.results.find((r) => r.target === "colab-gpu-t4")?.status).toBe("disabled");
    expect(preflight.results.find((r) => r.target === "colab-gpu-a100")?.status).toBe("disabled");

    const dir = makeTempDir("af-colab-disabled-render-");
    const blendPath = path.join(dir, "scene.blend");
    fs.writeFileSync(blendPath, Buffer.from("BLENDER-fake-bytes"));
    await expect(
      renderSequenceViaDriver({
        repoRoot: REPO_ROOT,
        computeTarget: "colab-gpu-t4",
        blendPath,
        outDir: path.join(dir, "out"),
      }),
    ).rejects.toThrow(ResourceDisabledError);
    expect(hits).toBe(0);
  });

  it("blocks missing token, 401/403 auth errors, and non-loopback HTTP; returns ready on mock /runtimespecs", async () => {
    registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
    const secret = "ya29.super-secret-oauth-token-xyz";
    let mode: "ok" | "401" | "403" = "ok";
    const { url } = await startServer((req, res) => {
      expect(req.url).toBe("/runtimespecs");
      expect(req.headers.authorization).toBe(`Bearer ${secret}`);
      if (mode === "401" || mode === "403") {
        res.statusCode = Number(mode);
        res.end(JSON.stringify({ error: `bad token ${secret}` }));
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ runtimeSpecs: [{ name: "gpu-t4" }, { name: "gpu-a100" }] }));
    });

    const insecureRemote = makeColabEntry({
      enabled: true,
      endpointUrl: "http://example.invalid/v1beta",
    });
    const probeInsecure = await defaultResourcePluginRegistry.probeEntry(
      insecureRemote,
      [insecureRemote],
      { repoRoot: REPO_ROOT, timeoutMs: 3000, env: { COLAB_ACCESS_TOKEN: secret } },
    );
    expect(probeInsecure.status).toBe("blocked");
    expect(probeInsecure.detail).toMatch(/HTTPS/i);

    const enabledEntry = makeColabEntry({ enabled: true, endpointUrl: url });
    const probeNoToken = await defaultResourcePluginRegistry.probeEntry(
      enabledEntry,
      [enabledEntry],
      { repoRoot: REPO_ROOT, timeoutMs: 3000, env: {} },
    );
    expect(probeNoToken.status).toBe("blocked");
    expect(probeNoToken.detail).toContain("COLAB_ACCESS_TOKEN");

    const probeReady = await defaultResourcePluginRegistry.probeEntry(
      enabledEntry,
      [enabledEntry],
      { repoRoot: REPO_ROOT, timeoutMs: 3000, env: { COLAB_ACCESS_TOKEN: secret } },
    );
    expect(probeReady.status).toBe("ready");
    expect(probeReady.available).toBe(true);
    expect(probeReady.detail).toContain("2 runtime specs");

    for (const errMode of ["401", "403"] as const) {
      mode = errMode;
      const probeAuth = await defaultResourcePluginRegistry.probeEntry(
        enabledEntry,
        [enabledEntry],
        { repoRoot: REPO_ROOT, timeoutMs: 3000, env: { COLAB_ACCESS_TOKEN: secret } },
      );
      expect(probeAuth.status).toBe("blocked");
      expect(probeAuth.detail).not.toContain(secret);
    }
  });

  it("runs full mock lifecycle create -> get -> upload -> exec -> download (SHA-256) -> delete, and guarantees finally teardown + redaction", async () => {
    registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
    const oauthSecret = "ya29.oauth-lifecycle-secret";
    const proxySecret = "proxy-token-secret-987654";
    const dir = makeTempDir("af-colab-lifecycle-");
    const blendBytes = Buffer.from("BLENDER-v53-test-scene-payload");
    const blendPath = path.join(dir, "scene.blend");
    const mp4Bytes = Buffer.from("00000018ftypmp42-fake-rendered-mp4-output");
    const mp4Path = path.join(dir, "out", "render.mp4");
    fs.writeFileSync(blendPath, blendBytes);

    let events: string[] = [];
    let uploadedBase64 = "";
    let execMode: "ok" | "fail" = "ok";
    let deleteStatus = 200;

    const { url } = await startServer(async (req, res) => {
      const reqUrl = req.url ?? "";
      events.push(`${req.method} ${reqUrl}`);
      res.setHeader("Content-Type", "application/json");

      if (req.method === "POST" && reqUrl === "/runtimes") {
        expect(req.headers.authorization).toBe(`Bearer ${oauthSecret}`);
        const createBody = JSON.parse(await readBody(req)) as Record<string, unknown>;
        expect(createBody).toEqual({
          runtimeSpec: {
            variant: "VARIANT_GPU",
            accelerator: "T4",
            shape: "SHAPE_STANDARD",
          },
        });
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            name: "operations/op-001",
            metadata: { target: "runtimes/rt-001" },
            done: false,
          }),
        );
        return;
      }
      if (req.method === "GET" && reqUrl === "/operations/op-001") {
        expect(req.headers.authorization).toBe(`Bearer ${oauthSecret}`);
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            name: "operations/op-001",
            done: true,
            response: {
              name: "runtimes/rt-001",
            },
          }),
        );
        return;
      }
      if (req.method === "GET" && reqUrl === "/runtimes/rt-001") {
        expect(req.headers.authorization).toBe(`Bearer ${oauthSecret}`);
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            name: "runtimes/rt-001",
            connectionInfo: { url, token: proxySecret },
          }),
        );
        return;
      }
      if (req.method === "PUT" && reqUrl === "/api/contents/content/scene.blend") {
        expect(req.headers["x-colab-runtime-proxy-token"]).toBe(proxySecret);
        const body = JSON.parse(await readBody(req)) as { content: string };
        uploadedBase64 = body.content;
        res.statusCode = 201;
        res.end(JSON.stringify({ path: "content/scene.blend" }));
        return;
      }
      if (req.method === "POST" && reqUrl === "/exec") {
        expect(req.headers["x-colab-runtime-proxy-token"]).toBe(proxySecret);
        await readBody(req);
        if (execMode === "fail") {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              ok: false,
              exitCode: 1,
              stderr: `crash leaking ${oauthSecret} and ${proxySecret}`,
              error: `exec failed with ${oauthSecret} and ${proxySecret}`,
            }),
          );
          return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, exitCode: 0, stdout: "render done" }));
        return;
      }
      if (req.method === "GET" && reqUrl === "/files/content/output.mp4") {
        expect(req.headers["x-colab-runtime-proxy-token"]).toBe(proxySecret);
        res.statusCode = 200;
        res.setHeader("Content-Type", "video/mp4");
        res.end(mp4Bytes);
        return;
      }
      if (req.method === "DELETE" && reqUrl === "/runtimes/rt-001") {
        expect(req.headers.authorization).toBe(`Bearer ${oauthSecret}`);
        res.statusCode = deleteStatus;
        res.end(deleteStatus === 200 ? "{}" : JSON.stringify({ error: "delete boom" }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: `unexpected ${req.method} ${reqUrl}` }));
    });

    const entry = makeColabEntry({
      enabled: true,
      endpointUrl: url,
      config: { execEndpointUrl: `${url}/exec` },
    });

    // 1. Happy path
    const okRes = await defaultResourcePluginRegistry.invokeEntry(entry, [entry], {
      action: "run_blender_render",
      repoRoot: REPO_ROOT,
      env: { COLAB_ACCESS_TOKEN: oauthSecret },
      timeoutMs: 10_000,
      args: { blendPath, outputMp4Path: mp4Path, engine: "CYCLES", device: "gpu", samples: 32 },
    });
    expect(okRes.ok).toBe(true);
    expect(Buffer.from(uploadedBase64, "base64").equals(blendBytes)).toBe(true);
    expect(fs.existsSync(mp4Path)).toBe(true);
    expect(okRes.data?.outputSha256).toBe(sha256Buffer(mp4Bytes));
    expect(okRes.data?.blendSha256).toBe(sha256Buffer(blendBytes));
    expect(okRes.data?.teardownOk).toBe(true);
    expect(okRes.data?.teardownWarning).toBeUndefined();
    expect(events).toEqual([
      "POST /runtimes",
      "GET /operations/op-001",
      "GET /runtimes/rt-001",
      "PUT /api/contents/content/scene.blend",
      "POST /exec",
      "GET /files/content/output.mp4",
      "DELETE /runtimes/rt-001",
    ]);

    // 2. Execution failure still triggers finally DELETE, surfaces teardownWarning on HTTP 500, and redacts secrets
    events = [];
    execMode = "fail";
    deleteStatus = 500;
    const failPath = path.join(dir, "out", "should-not-exist.mp4");
    const failRes = await defaultResourcePluginRegistry.invokeEntry(entry, [entry], {
      action: "run_blender_render",
      repoRoot: REPO_ROOT,
      env: { COLAB_ACCESS_TOKEN: oauthSecret },
      timeoutMs: 10_000,
      args: { blendPath, outputMp4Path: failPath },
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.error).not.toContain(oauthSecret);
    expect(failRes.error).not.toContain(proxySecret);
    expect(failRes.error).toContain("[REDACTED]");
    expect(failRes.data?.teardownOk).toBe(false);
    expect(typeof failRes.data?.teardownWarning).toBe("string");
    expect(String(failRes.data?.teardownWarning)).not.toContain(oauthSecret);
    expect(String(failRes.data?.teardownWarning)).not.toContain(proxySecret);
    expect(events).toContain("DELETE /runtimes/rt-001");
    expect(fs.existsSync(failPath)).toBe(false);

    // Ensure driver ID matches registration
    expect(COLAB_COMPUTE_DRIVER_ID).toBe("colab-http-compute");
  });

  it("encodes real v1beta runtimeSpec variants, query params, LRO errors, and cleans up metadata.target on failure", async () => {
    registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
    const oauthSecret = "ya29.spec-check-secret";
    const captured: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    let failOperation = false;

    const { url } = await startServer(async (req, res) => {
      const reqUrl = req.url ?? "";
      res.setHeader("Content-Type", "application/json");
      if (req.method === "POST" && reqUrl.startsWith("/runtimes")) {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        captured.push({ method: req.method, url: reqUrl, body });
        if (failOperation) {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              name: "operations/op-fail",
              metadata: { target: "runtimes/rt-fail" },
              done: true,
              error: { code: 9, message: `quota exceeded for ${oauthSecret}` },
            }),
          );
          return;
        }
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            name: "operations/op-done",
            done: true,
            response: { name: "runtimes/rt-spec-1" },
          }),
        );
        return;
      }
      if (req.method === "DELETE" && reqUrl === "/runtimes/rt-fail") {
        captured.push({ method: req.method, url: reqUrl, body: {} });
        res.statusCode = 200;
        res.end("{}");
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    const entry = makeColabEntry({ enabled: true, endpointUrl: url });
    const invoke = (args: Record<string, unknown>, customEntry = entry) =>
      defaultResourcePluginRegistry.invokeEntry(customEntry, [customEntry], {
        action: "create_runtime",
        repoRoot: REPO_ROOT,
        env: { COLAB_ACCESS_TOKEN: oauthSecret },
        timeoutMs: 10_000,
        args,
      });

    // 1. Explicit structured v1beta spec + optional idempotency/runtimeId query params
    const structuredRes = await invoke({
      runtimeSpec: { variant: "VARIANT_GPU", accelerator: "A100", shape: "SHAPE_HIGHMEM" },
      requestId: "11111111-2222-4333-8444-555555555555",
      runtimeId: "my-a100-rt",
    });
    expect(structuredRes.ok).toBe(true);
    expect(structuredRes.data?.runtimeId).toBe("rt-spec-1");
    expect(structuredRes.data?.operationName).toBe("operations/op-done");
    expect(captured[0]).toEqual({
      method: "POST",
      url: "/runtimes?requestId=11111111-2222-4333-8444-555555555555&runtimeId=my-a100-rt",
      body: {
        runtimeSpec: { variant: "VARIANT_GPU", accelerator: "A100", shape: "SHAPE_HIGHMEM" },
      },
    });

    // 2. Shorthand CPU & TPU specs
    expect((await invoke({ runtimeSpec: "cpu-standard" })).ok).toBe(true);
    expect(captured[1]?.body).toEqual({
      runtimeSpec: { variant: "VARIANT_CPU", accelerator: "NONE", shape: "SHAPE_STANDARD" },
    });
    expect((await invoke({ runtimeSpec: "cpu-highmem" })).ok).toBe(true);
    expect(captured[2]?.body).toEqual({
      runtimeSpec: { variant: "VARIANT_CPU", accelerator: "NONE", shape: "SHAPE_HIGHMEM" },
    });
    expect((await invoke({ runtimeSpec: "tpu-v5e1" })).ok).toBe(true);
    expect(captured[3]?.body).toEqual({
      runtimeSpec: { variant: "VARIANT_TPU", accelerator: "V5E1", shape: "SHAPE_STANDARD" },
    });

    // 3. Unresolvable runtimeSpec fails cleanly without HTTP call
    const beforeCount = captured.length;
    const bareEntry = makeColabEntry({
      enabled: true,
      endpointUrl: url,
      config: { runtimeSpec: "invalid-spec", gpuType: undefined },
    });
    const invalidRes = await invoke({}, bareEntry);
    expect(invalidRes.ok).toBe(false);
    expect(invalidRes.error).toMatch(/runtimeSpec/i);
    expect(captured.length).toBe(beforeCount);

    // 4. LRO error during run_blender_render still attempts DELETE on metadata.target and redacts secrets
    failOperation = true;
    const dir = makeTempDir("af-colab-lro-fail-");
    const blendPath = path.join(dir, "scene.blend");
    fs.writeFileSync(blendPath, Buffer.from("BLENDER-lro-fail"));
    const failRender = await defaultResourcePluginRegistry.invokeEntry(entry, [entry], {
      action: "run_blender_render",
      repoRoot: REPO_ROOT,
      env: { COLAB_ACCESS_TOKEN: oauthSecret },
      timeoutMs: 10_000,
      args: { blendPath, outputMp4Path: path.join(dir, "out.mp4") },
    });
    expect(failRender.ok).toBe(false);
    expect(failRender.error).toContain("[REDACTED]");
    expect(failRender.error).not.toContain(oauthSecret);
    expect(failRender.data?.runtimeId).toBe("rt-fail");
    expect(failRender.data?.teardownOk).toBe(true);
    expect(captured.some((c) => c.method === "DELETE" && c.url === "/runtimes/rt-fail")).toBe(true);
  });
});
