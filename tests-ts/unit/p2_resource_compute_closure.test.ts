import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { text as readStreamText } from "node:stream/consumers";
import { ReadableStream as NodeReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../domains/game/src/drivers/godotDriver.js";
import { IMAGE_DOMAIN_RESOURCES } from "../../domains/image/src/resourceSubscription.js";
import "../../domains/modeling/src/drivers/blenderDriver.js";
import "../../domains/modeling/src/drivers/scultaDriver.js";
import { MODELING_DOMAIN_RESOURCES } from "../../domains/modeling/src/resourceSubscription.js";
import "../../domains/video/src/drivers/asrWhisperDriver.js";
import "../../domains/video/src/drivers/edgeTtsDriver.js";
import "../../domains/video/src/drivers/imagemagickDriver.js";
import "../../domains/video/src/drivers/kokoroDriver.js";
import "../../domains/video/src/drivers/manimDriver.js";
import "../../domains/video/src/drivers/matteCutoutDriver.js";
import "../../domains/video/src/drivers/openaiTtsDriver.js";
import "../../domains/video/src/drivers/soxDriver.js";
import { VIDEO_DOMAIN_RESOURCES } from "../../domains/video/src/resourceSubscription.js";
import { createComfyUiHttpVideoProviderModule } from "../../domains/video/src/video-diffusion/comfyuiHttpVideo.js";
import { VideoGenProviderRegistry } from "../../domains/video/src/video-diffusion/videoGenRegistry.js";
import { loadRootPluginRegistry } from "../../platform/config/registryKernel.js";
import {
  defaultPlatformConfigContext,
  isComputeDisabled,
  ResourceDisabledError,
} from "../../platform/config/runtimeContext.js";
import { ResourceEnableApprovalError } from "../../platform/contracts/pluginRegistry.js";
import "../../platform/drivers/chromiumDriver.js";
import { colabComputeToolDriver } from "../../platform/drivers/colabComputeDriver.js";
import "../../platform/drivers/ffmpegDriver.js";
import { defaultToolDriverRegistry } from "../../platform/plugins/toolDriver.js";
import {
  ComputeBackendRegistry,
  defaultComputeBackendRegistry,
  releaseAllComputeLeases,
  withComputeSession,
} from "../../platform/resources/computeSession.js";
import {
  type ComputeSession,
  type ResourceAdapterPlugin,
  type ServiceBlueprint,
  type UnifiedResourceRegistryFileInput,
  UnifiedResourceRegistryFileSchema,
} from "../../platform/resources/contracts.js";
import { unifiedResourcesToPluginRegistryConfig } from "../../platform/resources/migration.js";
import {
  ResourcePluginRegistry,
  resolveDomainComputeBackends,
} from "../../platform/resources/registry.js";
import { buildResourceCardsFromConfig } from "../../platform/resources/resourceCard.js";
import {
  loadUnifiedResourceRegistry,
  saveUnifiedResourceRegistry,
} from "../../platform/resources/storage.js";
import { discoverDomainSkills } from "../../platform/skills/loader.js";
import "../../resources/src/index.js";
import { comfyuiHttpImageModule } from "../../resources/src/imageProviders/comfyuiHttpImage.js";
import { ImageProviderRegistry } from "../../resources/src/imageProviders/registry.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempDirs: string[] = [];
const colabUrl = "https://colab.example.invalid";
const colabEnv = { COLAB_ACCESS_TOKEN: "offline-fixture" };

function mockFetch(handler: typeof fetch) {
  const mock = vi.fn(handler);
  vi.stubGlobal("fetch", mock);
  return mock;
}

function unexpectedFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): never {
  throw new Error(`Unexpected offline request: ${init?.method ?? "GET"} ${input}`);
}

beforeEach(() => {
  mockFetch(async (input, init) => unexpectedFetch(input, init));
});

afterEach(async () => {
  try {
    await releaseAllComputeLeases();
  } finally {
    defaultPlatformConfigContext.reset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-phase2-"));
  tempDirs.push(dir);
  return dir;
}

function registryFixture(input: UnifiedResourceRegistryFileInput) {
  const repoRoot = tempDir();
  const configPath = path.join(repoRoot, "fixture.json");
  const localPath = path.join(repoRoot, "fixture.local.json");
  const base = UnifiedResourceRegistryFileSchema.parse(input);
  fs.writeFileSync(configPath, JSON.stringify(base));
  return {
    repoRoot,
    configPath,
    localPath,
    base,
    reload: () =>
      loadUnifiedResourceRegistry(repoRoot, { configPath, hydrateContext: false }).unified,
  };
}

function skill(id: string) {
  return { id, name: id, path: `host/skills/${id}` };
}

function providerEntries(
  enabled: boolean,
): NonNullable<UnifiedResourceRegistryFileInput["resources"]> {
  return [
    {
      id: "google-flow",
      name: "Google Flow",
      adapterId: "google_flow_http_api",
      enabled,
      binding: { kind: "http_api" },
    },
    {
      id: "comfyui-http",
      name: "ComfyUI HTTP",
      adapterId: "comfyui_http",
      enabled,
      binding: { kind: "http_api" },
      compute: {
        default: "local",
        requiredModes: ["http_service"],
        requiredMounts: [{ slot: "models", targetPath: "/models", readOnly: true }],
      },
    },
  ];
}

function computeFixture() {
  return {
    local: {
      name: "Local",
      adapterId: "local_host",
      enabled: true,
      supportedModes: ["http_service"],
      supportedMountKinds: ["local_dir"],
      defaultMounts: { models: { kind: "local_dir", source: "fixture-models" } },
      binding: { kind: "binary" },
    },
    "colab-gpu-t4": {
      name: "Colab T4",
      adapterId: "colab_http_api",
      enabled: false,
      tags: ["domain:shared"],
      supportedModes: ["http_service", "batch_job"],
      supportedMountKinds: ["gdrive", "hf_cache", "s3_bucket"],
      binding: { kind: "http_api", endpointUrl: colabUrl, apiKeyEnv: "COLAB_ACCESS_TOKEN" },
      config: { gpuType: "T4", execEndpointUrl: `${colabUrl}/exec` },
    },
  } satisfies NonNullable<UnifiedResourceRegistryFileInput["compute"]>;
}

describe("v5 local registry overlays", () => {
  it("saves sparse overrides and inherits newly added base skills and resources", () => {
    const { repoRoot, configPath, localPath, base, reload } = registryFixture({
      schemaVersion: 5,
      resources: providerEntries(false),
      compute: computeFixture(),
      skills: { entries: [skill("visual-qc-review")] },
    });
    const next = structuredClone(base);
    next.compute!.local!.notes = "Local workstation override";
    expect(saveUnifiedResourceRegistry({ repoRoot, configPath, nextUnified: next }).savedPath).toBe(
      localPath,
    );
    const localText = fs.readFileSync(localPath, "utf8");
    expect(JSON.parse(localText)).toEqual({
      schemaVersion: 5,
      compute: { local: { notes: "Local workstation override" } },
    });

    const grownBase = {
      ...base,
      resources: [...base.resources, { ...base.resources[0]!, id: "new-flow", name: "New Flow" }],
      skills: { entries: [skill("visual-qc-review"), skill("videocreator-platform")] },
    };
    fs.writeFileSync(configPath, JSON.stringify(grownBase));
    const reloaded = reload();
    expect(reloaded.resources.map(({ id }) => id)).toEqual([
      "google-flow",
      "comfyui-http",
      "new-flow",
    ]);
    expect(reloaded.skills).toMatchObject(grownBase.skills);
    expect(reloaded.compute?.local?.notes).toBe("Local workstation override");
    expect(fs.readFileSync(localPath, "utf8")).toBe(localText);
  });

  it("persists resource and compute deletions as tombstones across saves and reloads", () => {
    const { repoRoot, configPath, localPath, base, reload } = registryFixture({
      schemaVersion: 5,
      resources: providerEntries(false),
      compute: computeFixture(),
    });
    let nextUnified = structuredClone(base);
    nextUnified.resources = nextUnified.resources.filter(({ id }) => id !== "google-flow");
    delete nextUnified.compute!["colab-gpu-t4"];
    for (let roundTrip = 0; roundTrip < 2; roundTrip++) {
      saveUnifiedResourceRegistry({ repoRoot, configPath, nextUnified });
      expect(JSON.parse(fs.readFileSync(localPath, "utf8"))).toEqual({
        schemaVersion: 5,
        resources: [{ id: "google-flow", $remove: true }],
        compute: { "colab-gpu-t4": { $remove: true } },
      });
      nextUnified = reload();
      expect(nextUnified.resources.map(({ id }) => id)).toEqual(["comfyui-http"]);
      expect(Object.keys(nextUnified.compute ?? {})).toEqual(["local"]);
    }
  });

  it("preserves nested provider, compute binding, env, and role siblings", () => {
    const compute = computeFixture();
    const colab = compute["colab-gpu-t4"];
    const { localPath, reload } = registryFixture({
      schemaVersion: 5,
      resources: providerEntries(false).map((entry) => ({
        ...entry,
        config: {
          image: { defaultModel: "image-base", timeoutSec: 20 },
          video: { defaultModel: "video-base", timeoutSec: 40 },
        },
      })),
      compute: {
        ...compute,
        "colab-gpu-t4": {
          ...colab,
          binding: { ...colab.binding, env: { CACHE_MODE: "base", KEEP_ENV: "retained" } },
        },
      },
      roles: {
        director: { primary: "codex_cli", timeoutSec: 60, maxConcurrency: 1 },
        visualReviewer: { primary: "codex_cli", timeoutSec: 70, requiresMultimodal: true },
        workers: { enabled: true, timeoutSec: 80, maxConcurrency: 3, notes: "Retained notes" },
      },
    });
    fs.writeFileSync(
      localPath,
      JSON.stringify({
        schemaVersion: 5,
        resources: [
          { id: "google-flow", config: { image: { timeoutSec: 25 } } },
          { id: "comfyui-http", config: { video: { timeoutSec: 45 } } },
        ],
        compute: {
          "colab-gpu-t4": { binding: { env: { CACHE_MODE: "local", ADDED_ENV: "new" } } },
        },
        roles: {
          director: { timeoutSec: 65 },
          visualReviewer: { timeoutSec: 75 },
          workers: { timeoutSec: 85 },
        },
      }),
    );
    const loaded = reload();
    expect(loaded.resources.map(({ config }) => config)).toEqual([
      {
        image: { defaultModel: "image-base", timeoutSec: 25 },
        video: { defaultModel: "video-base", timeoutSec: 40 },
      },
      {
        image: { defaultModel: "image-base", timeoutSec: 20 },
        video: { defaultModel: "video-base", timeoutSec: 45 },
      },
    ]);
    expect(loaded.compute?.["colab-gpu-t4"]?.binding).toEqual({
      ...colab.binding,
      env: { CACHE_MODE: "local", KEEP_ENV: "retained", ADDED_ENV: "new" },
    });
    expect(loaded.roles).toMatchObject({
      director: { primary: "codex_cli", timeoutSec: 65, maxConcurrency: 1 },
      visualReviewer: { primary: "codex_cli", timeoutSec: 75, requiresMultimodal: true },
      workers: { enabled: true, timeoutSec: 85, maxConcurrency: 3, notes: "Retained notes" },
    });
  });
});

describe("unified registry governance and projections", () => {
  it("hydrates compute disablement and builds deduplicated dual-domain cards", () => {
    const { repoRoot, configPath } = registryFixture({
      schemaVersion: 5,
      compute: computeFixture(),
      resources: providerEntries(false),
    });
    expect(isComputeDisabled("colab-gpu-t4")).toBe(false);
    const { config, unified } = loadRootPluginRegistry(repoRoot, { configPath });
    expect(isComputeDisabled("colab-gpu-t4")).toBe(true);
    expect(isComputeDisabled("local")).toBe(false);
    const cards = buildResourceCardsFromConfig(config, { unified });
    expect(cards.filter(({ category }) => category === "compute_backend")).toMatchObject([
      { id: "local", enabled: true },
      { id: "colab-gpu-t4", enabled: false },
    ]);
    for (const id of ["google-flow", "comfyui-http"]) {
      expect(config.imageProviders.some((provider) => provider.id === id)).toBe(true);
      expect(config.videoProviders.some((provider) => provider.id === id)).toBe(true);
      expect(cards.filter((card) => card.id === id)).toMatchObject([
        { category: "image_provider", categories: ["image_provider", "video_provider"] },
      ]);
    }
  });

  it("requires both Option B approval and a nonblank note, then appends each toggle", () => {
    const { repoRoot, configPath, localPath, base, reload } = registryFixture({
      schemaVersion: 5,
      compute: computeFixture(),
      resources: providerEntries(false),
    });
    const auditDir = path.join(repoRoot, "fixture-output");
    const auditPath = path.join(auditDir, "registry-audit.jsonl");
    const nextUnified = structuredClone(base);
    nextUnified.compute!["colab-gpu-t4"]!.enabled = true;
    nextUnified.resources[0]!.enabled = true;
    const options = { repoRoot, configPath, auditDir, nextUnified };
    for (const approval of [
      { approvalNote: "A note alone" },
      { userApprovedEnableToggle: true },
      { userApprovedEnableToggle: true, approvalNote: "  " },
    ]) {
      expect(() => saveUnifiedResourceRegistry({ ...options, ...approval })).toThrow(
        ResourceEnableApprovalError,
      );
      expect(fs.existsSync(localPath)).toBe(false);
      expect(fs.existsSync(auditPath)).toBe(false);
    }
    const approve = (next: typeof base, approvalNote: string) =>
      saveUnifiedResourceRegistry({
        ...options,
        nextUnified: next,
        approvalNote,
        userApprovedEnableToggle: true,
      });
    expect(approve(nextUnified, "  offline enable  ").changes).toHaveLength(2);
    expect(reload()).toEqual(nextUnified);
    const firstAudit = fs.readFileSync(auditPath, "utf8");
    expect(approve(base, "offline disable").changes).toHaveLength(2);
    expect(reload()).toEqual(base);
    const audit = fs.readFileSync(auditPath, "utf8");
    expect(audit.startsWith(firstAudit)).toBe(true);
    expect(
      audit
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toMatchObject([
      {
        id: "google-flow",
        category: "image_provider",
        previousEnabled: false,
        nextEnabled: true,
        approvalNote: "offline enable",
      },
      {
        id: "colab-gpu-t4",
        category: "compute",
        previousEnabled: false,
        nextEnabled: true,
        approvalNote: "offline enable",
      },
      {
        id: "google-flow",
        category: "image_provider",
        previousEnabled: true,
        nextEnabled: false,
        approvalNote: "offline disable",
      },
      {
        id: "colab-gpu-t4",
        category: "compute",
        previousEnabled: true,
        nextEnabled: false,
        approvalNote: "offline disable",
      },
    ]);
  });

  it("forwards the same compute session to the resource adapter", async () => {
    const registry = new ResourcePluginRegistry();
    const invoke = vi.fn<NonNullable<ResourceAdapterPlugin["invoke"]>>(async () => ({ ok: true }));
    registry.register({
      adapterId: "phase2_fixture_adapter",
      name: "Fixture adapter",
      bindingKind: "http_api",
      canonicalTags: ["category:image_provider"],
      probe: (entry) => ({
        toolId: entry.id,
        available: true,
        status: "ready",
        detail: "ok",
      }),
      invoke,
    });
    const { resources } = UnifiedResourceRegistryFileSchema.parse({
      schemaVersion: 5,
      resources: [
        {
          id: "fixture-resource",
          name: "Fixture resource",
          adapterId: "phase2_fixture_adapter",
          enabled: true,
          binding: { kind: "http_api" },
        },
      ],
    });
    const session: ComputeSession = {
      backendId: "local",
      modes: ["http_service"],
      release: async () => ({ ok: true }),
    };
    const request = { action: "generate" };
    await expect(registry.invokeEntry(resources[0]!, resources, request, session)).resolves.toEqual(
      { ok: true },
    );
    expect(invoke).toHaveBeenCalledExactlyOnceWith(resources[0], request, session);
    expect(invoke.mock.calls[0]?.[2]).toBe(session);
  });

  it.each([IMAGE_DOMAIN_RESOURCES, VIDEO_DOMAIN_RESOURCES, MODELING_DOMAIN_RESOURCES])(
    "resolves shared compute backends through the $domain compute selectors",
    (subscription) => {
      const unified = UnifiedResourceRegistryFileSchema.parse({
        schemaVersion: 5,
        compute: computeFixture(),
      });
      expect(subscription.computeSelectors).toEqual(
        expect.arrayContaining([
          {
            allTags: ["category:compute_backend"],
            anyTags: [`domain:${subscription.domain}`, "domain:shared"],
          },
        ]),
      );
      expect(resolveDomainComputeBackends(unified, subscription).map(({ id }) => id)).toEqual([
        "local",
        "colab-gpu-t4",
      ]);
    },
  );
});

function comfyFixture(kind: "image" | "video") {
  const repoRoot = tempDir();
  const unified = UnifiedResourceRegistryFileSchema.parse({
    schemaVersion: 5,
    resources: providerEntries(true),
    compute: computeFixture(),
  });
  const config = unifiedResourcesToPluginRegistryConfig(unified);
  const baseUrl = "https://comfy.example.invalid";
  const ensureService = vi.fn<NonNullable<ComputeSession["ensureService"]>>(async () => ({
    baseUrl,
  }));
  const release = vi.fn<ComputeSession["release"]>(async () => ({ ok: true }));
  const session = {
    backendId: "local",
    modes: ["http_service"],
    ensureService,
    release,
  } satisfies ComputeSession;
  const filename = kind === "image" ? "fixture.png" : "fixture.mp4";
  const bytes = `mock ${kind} artifact`;
  const outputPath = path.join(repoRoot, filename);
  const prompts: unknown[] = [];
  const calls: string[] = [];
  mockFetch(async (input, init) => {
    const url = new URL(String(input));
    const route = `${init?.method ?? "GET"} ${url.pathname}`;
    calls.push(route);
    if (url.origin !== baseUrl) return unexpectedFetch(input, init);
    switch (route) {
      case "POST /upload/image": {
        const body = init?.body;
        expect(body).toBeInstanceOf(FormData);
        expect((body as FormData).get("image")).toMatchObject({ name: "first-frame.png" });
        return Response.json({ name: "uploaded-frame.png" });
      }
      case "POST /prompt":
        prompts.push(JSON.parse(String(init?.body)).prompt);
        return Response.json({ prompt_id: `job-${prompts.length}` });
      case "GET /view":
        expect(url.searchParams.get("filename")).toBe(filename);
        return new Response(bytes);
      default:
        if (route === `GET /history/job-${prompts.length}`) {
          const key = kind === "image" ? "images" : "videos";
          return Response.json({
            [`job-${prompts.length}`]: { outputs: { output: { [key]: [{ filename }] } } },
          });
        }
        return unexpectedFetch(input, init);
    }
  });
  return {
    repoRoot,
    unified,
    config,
    session,
    ensureService,
    release,
    outputPath,
    bytes,
    prompts,
    calls,
  };
}

describe("ComfyUI HTTP provider registries", () => {
  it.each([
    { stage: "draft" as const, steps: 12, width: 768, height: 432 },
    { stage: "final" as const, steps: 28, width: 1280, height: 720 },
  ])(
    "runs image $stage with resolved mounts and writes the output",
    async ({ stage, steps, width, height }) => {
      const fixture = comfyFixture("image");
      const { config, unified, repoRoot, session, outputPath } = fixture;
      const registry = new ImageProviderRegistry();
      registry.register(comfyuiHttpImageModule);
      const provider = config.imageProviders.find(({ id }) => id === "comfyui-http")!;
      const response = await registry.execute(
        config,
        provider,
        {
          projectId: "offline-image",
          prompt: "A lighthouse",
          mediaKind: "image",
          width: 256,
          height: 256,
          outputPath,
          extra: { stage, unified, repoRoot, computeSession: session },
        },
        { env: {} },
      );
      expect(response).toMatchObject({
        ok: true,
        outputPath,
        metadata: { profile: stage, backendId: "local", promptId: "job-1" },
      });
      expect(fixture.ensureService).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          healthPath: "/system_stats",
          mounts: [
            {
              slot: "models",
              kind: "local_dir",
              source: "fixture-models",
              targetPath: "/models",
              readOnly: true,
            },
          ],
        }),
        expect.any(AbortSignal),
      );
      expect(fixture.prompts).toMatchObject([
        {
          latent: { inputs: { width, height } },
          sampler: { inputs: { steps, latent_image: ["latent", 0] } },
        },
      ]);
      expect(fixture.calls).toEqual(["POST /prompt", "GET /history/job-1", "GET /view"]);
      expect(fs.readFileSync(outputPath, "utf8")).toBe(fixture.bytes);
      expect(fixture.release).not.toHaveBeenCalled();
    },
  );

  it("runs image-to-video with an injected session and reports the submitted job", async () => {
    const fixture = comfyFixture("video");
    const { config, unified, repoRoot, session, outputPath } = fixture;
    const firstFrame = path.join(repoRoot, "first-frame.png");
    fs.writeFileSync(firstFrame, "offline first frame");
    const registry = new VideoGenProviderRegistry();
    registry.register(createComfyUiHttpVideoProviderModule({ repoRoot, unified }));
    const provider = config.videoProviders.find(({ id }) => id === "comfyui-http")!;
    const onSubmitted = vi.fn();
    const result = await registry.resolveForProvider(provider).generate(
      provider,
      {
        prompt: "Light moves across the water",
        mode: "i2v",
        stage: "final",
        outputPath,
        computeSession: session,
        referencePaths: [{ role: "first_frame", path: firstFrame }],
        onSubmitted,
      },
      {},
    );
    expect(result).toMatchObject({
      status: "succeeded",
      providerId: "comfyui-http",
      jobId: "job-1",
      outputPath,
    });
    expect(onSubmitted).toHaveBeenCalledExactlyOnceWith({ providerJobId: "job-1" });
    expect(fixture.ensureService).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        mounts: [expect.objectContaining({ slot: "models", kind: "local_dir" })],
      }),
      expect.any(AbortSignal),
    );
    expect(fixture.prompts).toMatchObject([
      {
        image: { inputs: { image: "uploaded-frame.png" } },
        conditioning: { inputs: { init_image: ["image", 0], width: 1280, height: 720 } },
        sampler: { inputs: { steps: 28 } },
      },
    ]);
    expect(fixture.calls).toEqual([
      "POST /upload/image",
      "POST /prompt",
      "GET /history/job-1",
      "GET /view",
    ]);
    expect(fs.readFileSync(outputPath, "utf8")).toBe(fixture.bytes);
    expect(fixture.release).not.toHaveBeenCalled();
  });
});

describe("compute sessions and Colab driver", () => {
  it("uses the local service blueprint's custom health path", async () => {
    const repoRoot = tempDir();
    const compute = computeFixture();
    const unified = UnifiedResourceRegistryFileSchema.parse({
      schemaVersion: 5,
      compute: { local: { ...compute.local, config: { probeHealth: true } } },
    });
    const blueprint: ServiceBlueprint = {
      serviceId: "fixture",
      port: 8188,
      healthPath: "/ready/status",
      mounts: [],
    };
    const url = "http://127.0.0.1:8188";
    const fetch = mockFetch(async (input, init) =>
      String(input) === url + blueprint.healthPath
        ? new Response(null, { status: 204 })
        : unexpectedFetch(input, init),
    );
    const result = await withComputeSession(
      { repoRoot, unified, explicitTarget: "local" },
      (session) => session.ensureService!(blueprint),
    );
    expect(result).toMatchObject({ result: { baseUrl: url }, releaseResult: { ok: true } });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `${url}/ready/status`,
      expect.objectContaining({ redirect: "error" }),
    );
  });

  it("lazily creates a Colab runtime, sets up mounts, and skips bootstrap once healthy", async () => {
    const repoRoot = tempDir();
    const compute = computeFixture()["colab-gpu-t4"];
    const { compute: parsed } = UnifiedResourceRegistryFileSchema.parse({
      schemaVersion: 5,
      compute: { "colab-gpu-t4": { ...compute, enabled: true } },
    });
    const backend = defaultComputeBackendRegistry.get("colab_http_api")!;
    const blueprint: ServiceBlueprint = {
      serviceId: "fixture",
      port: 8188,
      healthPath: "/ready",
      startupTimeoutSec: 2,
      bootstrap: { command: "start-fixture-service" },
      mounts: [
        {
          slot: "drive",
          kind: "gdrive",
          source: "/content/drive/MyDrive/tools",
          targetPath: "/content/tools",
        },
        { slot: "cache", kind: "hf_cache", source: "fixture-cache", targetPath: "/content/cache" },
        {
          slot: "models",
          kind: "s3_bucket",
          source: "s3://fixture-models",
          targetPath: "/content/models",
          envRef: "MODEL_BUCKET",
          readOnly: true,
        },
      ],
    };
    const events: string[] = [];
    const scripts: string[] = [];
    const connectionInfo = {
      url: colabUrl,
      token: "fixture-proxy",
      serviceBaseUrl: `${colabUrl}/service`,
    };
    let healthy = false;
    const fetch = mockFetch(async (input, init) => {
      const url = new URL(String(input));
      if (url.origin !== colabUrl) return unexpectedFetch(input, init);
      const route = `${init?.method ?? "GET"} ${url.pathname}`;
      events.push(route);
      switch (route) {
        case "POST /runtimes":
          return Response.json({ name: "runtimes/fixture-runtime" });
        case "GET /runtimes/fixture-runtime":
          return Response.json({ connectionInfo });
        case "GET /service/ready":
          expect(new Headers(init?.headers).get("X-Colab-Runtime-Proxy-Token")).toBe(
            connectionInfo.token,
          );
          return new Response(null, { status: healthy ? 204 : 503 });
        case "POST /exec": {
          const { code, runtimeId } = JSON.parse(String(init?.body)) as {
            code: string;
            runtimeId: string;
          };
          expect(runtimeId).toBe("fixture-runtime");
          scripts.push(code);
          if (code.includes("start-fixture-service")) healthy = true;
          return Response.json({ ok: true, exitCode: 0 });
        }
        case "DELETE /runtimes/fixture-runtime":
          return new Response(null, { status: 204 });
        default:
          return unexpectedFetch(input, init);
      }
    });
    const session = await backend.acquireSession("colab-gpu-t4", parsed!["colab-gpu-t4"]!, {
      repoRoot,
      env: colabEnv,
      mounts: [],
    });
    try {
      expect(fetch).not.toHaveBeenCalled();
      const endpoint = {
        baseUrl: connectionInfo.serviceBaseUrl,
        headers: { "X-Colab-Runtime-Proxy-Token": connectionInfo.token },
      };
      await expect(
        Promise.all([session.ensureService!(blueprint), session.ensureService!(blueprint)]),
      ).resolves.toEqual([endpoint, endpoint]);
      await expect(session.ensureService!(blueprint)).resolves.toEqual(endpoint);
      expect(events).toEqual([
        "POST /runtimes",
        "GET /runtimes/fixture-runtime",
        "GET /service/ready",
        "POST /exec",
        "GET /service/ready",
        "GET /service/ready",
        "POST /exec",
      ]);
      expect(scripts).toHaveLength(2);
      for (const code of scripts) {
        for (const mount of blueprint.mounts) {
          expect(code).toContain(mount.source);
          expect(code).toContain(mount.targetPath);
        }
        expect(code).toContain("drive.mount");
        expect(code).toContain("HUGGINGFACE_HUB_CACHE");
        expect(code).toContain("mount-s3");
        expect(code).toContain("MODEL_BUCKET");
      }
      expect(scripts[0]).toContain("start-fixture-service");
      expect(scripts[1]).not.toContain("start-fixture-service");
    } finally {
      await expect(session.release()).resolves.toEqual({ ok: true });
    }
    expect(events.at(-1)).toBe("DELETE /runtimes/fixture-runtime");
  });

  it("blocks a Colab driver call when the hydrated compute backend is disabled", async () => {
    const { repoRoot, configPath } = registryFixture({
      schemaVersion: 5,
      compute: computeFixture(),
    });
    loadRootPluginRegistry(repoRoot, { configPath });
    await expect(
      colabComputeToolDriver.invoke!(
        { id: "colab-gpu-t4", enabled: true, url: colabUrl },
        {
          action: "list_specs",
          env: colabEnv,
        },
      ),
    ).rejects.toThrow(ResourceDisabledError);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("retries transient Colab deletion in finally and surfaces the Blender installation hint", async () => {
    const repoRoot = tempDir();
    const outputPath = path.join(repoRoot, "render.mp4");
    const blendPath = path.join(repoRoot, "scene.blend");
    fs.writeFileSync(blendPath, "offline blend fixture");
    const events: string[] = [];
    let deletes = 0;
    const hint =
      "Install blender on PATH or mount a Blender Linux tar archive and set blenderArchivePath or blenderInstallDir.";
    mockFetch(async (input, init) => {
      const url = new URL(String(input));
      if (url.origin !== colabUrl) return unexpectedFetch(input, init);
      const route = `${init?.method ?? "GET"} ${url.pathname}`;
      events.push(route);
      switch (route) {
        case "POST /runtimes":
          return Response.json({
            name: "runtimes/fixture-runtime",
            connectionInfo: { url: colabUrl, token: "fixture-proxy" },
          });
        case "PUT /api/contents/content/scene.blend": {
          const body = init?.body;
          expect(body).toBeInstanceOf(NodeReadableStream);
          const upload = JSON.parse(await readStreamText(body as NodeReadableStream)) as {
            content: string;
          };
          expect(Buffer.from(upload.content, "base64").toString("utf8")).toBe(
            "offline blend fixture",
          );
          return Response.json({ path: "content/scene.blend" }, { status: 201 });
        }
        case "POST /exec": {
          const { code } = JSON.parse(String(init?.body)) as { code: string };
          expect(code).toContain("def ensureBlenderAvailable():");
          expect(code).toContain(hint);
          return Response.json({ ok: false, exitCode: 1, error: hint });
        }
        case "DELETE /runtimes/fixture-runtime":
          return ++deletes === 1
            ? Response.json({ error: "transient" }, { status: 503 })
            : new Response(null, { status: 204 });
        default:
          return unexpectedFetch(input, init);
      }
    });
    const result = await colabComputeToolDriver.invoke!(
      {
        id: "colab-gpu-t4",
        enabled: true,
        url: colabUrl,
        config: computeFixture()["colab-gpu-t4"].config,
      },
      {
        action: "run_blender_render",
        env: colabEnv,
        repoRoot,
        timeoutMs: 5_000,
        args: { blendPath, outputMp4Path: outputPath },
      },
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(hint),
      data: { teardownOk: true },
    });
    expect(events).toEqual([
      "POST /runtimes",
      "PUT /api/contents/content/scene.blend",
      "POST /exec",
      "DELETE /runtimes/fixture-runtime",
      "DELETE /runtimes/fixture-runtime",
    ]);
    expect(fs.existsSync(outputPath)).toBe(false);
  });

  it("counts a live reservation from another process and frees the slot when the lease is released", async () => {
    const repoRoot = tempDir();
    const compute = computeFixture()["colab-gpu-t4"];
    const backendId = "colab-gpu-t4";
    const unified = UnifiedResourceRegistryFileSchema.parse({
      schemaVersion: 5,
      compute: { [backendId]: { ...compute, enabled: true, config: { maxConcurrentVms: 1 } } },
    });
    const registry = new ComputeBackendRegistry();
    const release = vi.fn<ComputeSession["release"]>(async () => ({ ok: true }));
    const backend = defaultComputeBackendRegistry.get("colab_http_api")!;
    const acquireSession = vi.fn<typeof backend.acquireSession>(async (id, def) => ({
      backendId: id,
      modes: def.supportedModes,
      release,
    }));
    registry.register({ ...backend, acquireSession });
    const options = { repoRoot, unified, registry, explicitTarget: backendId };
    const slotsPath = path.join(repoRoot, ".local", "agentforge-compute-vms.json");
    fs.mkdirSync(path.dirname(slotsPath));
    // Seed the interprocess file with Vitest's live parent PID without spawning another worker.
    const otherSlot = { backendId, id: "parent-fixture", pid: process.ppid };
    fs.writeFileSync(slotsPath, JSON.stringify([otherSlot]));
    const run = async (session: ComputeSession) => session.backendId;
    await expect(withComputeSession(options, run)).rejects.toThrow(/maxConcurrentVms \(1\)/);
    expect(acquireSession).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(slotsPath, "utf8"))).toEqual([otherSlot]);

    fs.writeFileSync(slotsPath, "[]");
    await expect(
      withComputeSession({ ...options, leaseKey: "phase2-held" }, run),
    ).resolves.toMatchObject({ result: backendId });
    expect(release).not.toHaveBeenCalled();
    await expect(
      withComputeSession({ ...options, leaseKey: "phase2-blocked" }, run),
    ).rejects.toThrow(/maxConcurrentVms \(1\)/);
    expect(acquireSession).toHaveBeenCalledTimes(1);
    await releaseAllComputeLeases();
    expect(release).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(slotsPath, "utf8"))).toEqual([]);
    await expect(withComputeSession(options, run)).resolves.toMatchObject({
      result: backendId,
      releaseResult: { ok: true },
    });
    expect(acquireSession).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fs.readFileSync(slotsPath, "utf8"))).toEqual([]);
  });
});

describe("Layer-2A driver contracts", () => {
  const drivers = defaultToolDriverRegistry.list();
  const skills = discoverDomainSkills(
    ["host", "domains/image", "domains/video", "domains/modeling", "domains/game"].map((root) =>
      path.join(repoRoot, root, "skills"),
    ),
  );

  it("registers all 17 Layer-2A drivers", () => {
    expect(drivers.map(({ id }) => id).sort()).toEqual([
      "asr-whisper",
      "blender-3d",
      "chromium",
      "colab-http-compute",
      "edge-tts",
      "ffmpeg",
      "ffprobe",
      "godot",
      "godot-export-templates",
      "google-flow-http",
      "imagemagick",
      "kokoro-local",
      "manim",
      "matte-cutout",
      "openai-tts",
      "sculta-mcp",
      "sox",
    ]);
  });

  it.each(drivers)("$id returns a populated transport and capabilities profile", async (driver) => {
    const readyReport = {
      toolId: driver.id,
      available: true,
      status: "ready" as const,
      detail: "Offline fixture",
    };
    // Google Flow's probe derives its report from local configuration alone.
    const report =
      driver.id === "google-flow-http"
        ? await driver.probe(undefined, {
            repoRoot,
            env: {
              FLOW2API_BASE_URL: "https://flow.example.invalid",
              FLOW2API_API_KEY: "offline-fixture",
            },
          })
        : readyReport;
    expect(driver.getCompatProfile).toBeTypeOf("function");
    const profile = driver.getCompatProfile?.(report);
    expect(profile).toMatchObject({
      transport: expect.stringMatching(/\S/),
      capabilities: expect.any(Array),
    });
    expect(profile?.capabilities).not.toHaveLength(0);
    expect(profile?.capabilities).toEqual(expect.arrayContaining([expect.stringMatching(/\S/)]));
  });

  it.each(drivers)("$id references existing worker skills", (driver) => {
    const refs = driver.workerSkillRefs ?? [];
    expect(refs.length).toBeGreaterThan(0);
    for (const { skillId, referencePath } of refs) {
      const skill = skills.find(({ id }) => id === skillId);
      expect(skill, skillId).toBeDefined();
      expect(fs.statSync(skill!.skillDir).isDirectory()).toBe(true);
      expect(fs.statSync(path.join(skill!.skillDir, "SKILL.md")).isFile()).toBe(true);
      if (referencePath)
        expect(fs.statSync(path.join(skill!.skillDir, referencePath)).isFile()).toBe(true);
    }
  });
});
